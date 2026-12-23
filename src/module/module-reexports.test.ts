import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { ModuleScanner, ModuleCompiler } from './module-scanner';
import { ModuleBoundaryError } from './module-boundaries';
import { Module, Global } from '../decorators/module.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { forwardRef } from '../interfaces/module.interface';
import { Container } from '../container/container';
import type { DynamicModule } from '../interfaces/module.interface';

const compile = async (root: any, strict = false) => {
  const container = new Container();
  const scanner = new ModuleScanner();
  const compiler = new ModuleCompiler(container, scanner, { strictModuleBoundaries: strict });
  await compiler.compile(root);
  return { container, scanner, compiler };
};

describe('Module re-exports — exports: [OtherModule]', () => {
  test('transitively re-exports providers and makes them resolve for importers', async () => {
    @Injectable()
    class UserService { name = 'users'; }
    @Module({ providers: [UserService], exports: [UserService] })
    class UsersModule {}

    @Module({ imports: [UsersModule], exports: [UsersModule] })
    class UsersPublicModule {}

    @Injectable()
    class Consumer {
      constructor(public readonly users: UserService) {}
    }
    @Module({ imports: [UsersPublicModule], providers: [Consumer] })
    class ConsumerModule {}

    const { container } = await compile(ConsumerModule, true);
    const consumer = await container.resolve(Consumer);
    expect(consumer.users).toBeInstanceOf(UserService);
    expect(consumer.users.name).toBe('users');
  });

  test('re-exports nested modules transitively (A -> B -> C -> D)', async () => {
    @Injectable()
    class DeepSvc {}
    @Module({ providers: [DeepSvc], exports: [DeepSvc] })
    class DeepModule {}

    @Module({ imports: [DeepModule], exports: [DeepModule] })
    class MidModule {}

    @Module({ imports: [MidModule], exports: [MidModule] })
    class HighModule {}

    @Injectable()
    class TopConsumer {
      constructor(public readonly deep: DeepSvc) {}
    }
    @Module({ imports: [HighModule], providers: [TopConsumer] })
    class TopModule {}

    const { container } = await compile(TopModule, true);
    expect(await container.resolve(TopConsumer)).toBeInstanceOf(TopConsumer);
  });

  test('re-exported module provider stays private when the module only exports a subset', async () => {
    @Injectable()
    class PublicSvc {}
    @Injectable()
    class PrivateSvc {}
    @Module({ providers: [PublicSvc, PrivateSvc], exports: [PublicSvc] })
    class BaseModule {}

    @Module({ imports: [BaseModule], exports: [BaseModule] })
    class FacadeModule {}

    @Injectable()
    class Sneaky {
      constructor(public readonly priv: PrivateSvc) {}
    }
    @Module({ imports: [FacadeModule], providers: [Sneaky] })
    class SneakyModule {}

    await expect(compile(SneakyModule, true)).rejects.toBeInstanceOf(ModuleBoundaryError);
  });

  test('mixed exports: own provider + re-exported module works', async () => {
    @Injectable()
    class BaseSvc {}
    @Module({ providers: [BaseSvc], exports: [BaseSvc] })
    class BaseModule {}

    @Injectable()
    class OwnSvc {}
    @Module({ imports: [BaseModule], providers: [OwnSvc], exports: [OwnSvc, BaseModule] })
    class MixedModule {}

    @Module({ imports: [MixedModule] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    expect(await container.resolve(BaseSvc)).toBeInstanceOf(BaseSvc);
    expect(await container.resolve(OwnSvc)).toBeInstanceOf(OwnSvc);
  });

  test('re-exports a dynamic module (dynamic -> static module chaining)', async () => {
    @Injectable()
    class DynSvc {}
    class ConfigModule {
      static forRoot(): DynamicModule {
        return { module: ConfigModule, providers: [DynSvc], exports: [DynSvc] };
      }
    }

    @Module({ imports: [ConfigModule.forRoot()], exports: [ConfigModule] })
    class SharedModule {}

    @Injectable()
    class Consumer {
      constructor(public readonly dyn: DynSvc) {}
    }
    @Module({ imports: [SharedModule], providers: [Consumer] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    expect((await container.resolve(Consumer)).dyn).toBeInstanceOf(DynSvc);
  });

  test('re-exports a dynamic module object directly in exports (module: class)', async () => {
    @Injectable()
    class TokenSvc {}
    const dynamic: DynamicModule = {
      module: class TokenModule {},
      providers: [{ provide: 'TOKEN_SVC', useValue: new TokenSvc() }],
      exports: ['TOKEN_SVC'],
    };

    @Module({ imports: [dynamic], exports: [dynamic] })
    class SharedModule {}

    @Module({ imports: [SharedModule] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    expect(await container.resolve('TOKEN_SVC')).toBeInstanceOf(TokenSvc);
  });

  test('forwardRef in exports resolves the referenced module', async () => {
    @Injectable()
    class ForwardSvc {}
    @Module({ providers: [ForwardSvc], exports: [ForwardSvc] })
    class ForwardModule {}

    @Module({ imports: [ForwardModule], exports: [forwardRef(() => ForwardModule)] })
    class HostModule {}

    @Module({ imports: [HostModule] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    expect(await container.resolve(ForwardSvc)).toBeInstanceOf(ForwardSvc);
  });

  test('re-exporting an unimported module does not make its providers visible', async () => {
    @Injectable()
    class UnimportedSvc {}
    @Module({ providers: [UnimportedSvc], exports: [UnimportedSvc] })
    class UnimportedModule {}

    @Module({ exports: [UnimportedModule] })
    class BadModule {}

    const scanner = new ModuleScanner();
    const compiled = await scanner.scan(BadModule);
    expect(compiled.exports).toEqual([UnimportedModule]);

    // Strict boundary validation still flags consumers that rely on the
    // never-imported provider.
    @Injectable()
    class Consumer {
      constructor(public readonly svc: UnimportedSvc) {}
    }
    @Module({ imports: [BadModule], providers: [Consumer] })
    class AppModule {}
    await expect(compile(AppModule, true)).rejects.toBeInstanceOf(ModuleBoundaryError);
  });

  test('diamond re-exports resolve the same singleton', async () => {
    @Injectable()
    class SharedSvc {}
    @Module({ providers: [SharedSvc], exports: [SharedSvc] })
    class SharedModule {}
    @Module({ imports: [SharedModule], exports: [SharedModule] })
    class LeftModule {}
    @Module({ imports: [SharedModule], exports: [SharedModule] })
    class RightModule {}
    @Module({ imports: [LeftModule, RightModule], exports: [LeftModule, RightModule] })
    class FacadeModule {}

    @Injectable()
    class A { constructor(public readonly s: SharedSvc) {} }
    @Injectable()
    class B { constructor(public readonly s: SharedSvc) {} }
    @Module({ imports: [FacadeModule], providers: [A, B] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    const a = await container.resolve(A);
    const b = await container.resolve(B);
    expect(a.s).toBe(b.s);
  });

  test('@Global() module re-export: global module exporting another module exposes providers globally', async () => {
    @Injectable()
    class CoreSvc {}
    @Module({ providers: [CoreSvc], exports: [CoreSvc] })
    class CoreModule {}

    @Global()
    @Module({ imports: [CoreModule], exports: [CoreModule] })
    class GlobalFacade {}

    @Injectable()
    class Consumer {
      constructor(public readonly core: CoreSvc) {}
    }
    @Module({ imports: [GlobalFacade], providers: [Consumer] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    expect(await container.resolve(Consumer)).toBeInstanceOf(Consumer);
  });

  test('module re-export e2e through OrbitFactory + strictModuleBoundaries', async () => {
    const { OrbitFactory } = await import('../application/orbit-factory');
    @Injectable()
    class UsersSvc { list() { return ['a']; } }
    @Module({ providers: [UsersSvc], exports: [UsersSvc] })
    class UsersFeatureModule {}

    @Module({ imports: [UsersFeatureModule], exports: [UsersFeatureModule] })
    class UsersPublicModule {}

    @Controller('reexport-users')
    class UsersController {
      constructor(private readonly users: UsersSvc) {}
      @Get()
      list() { return this.users.list(); }
    }
    @Module({ imports: [UsersPublicModule], controllers: [UsersController] })
    class AppModule {}

    const app = await OrbitFactory.create(AppModule, { logger: false, strictModuleBoundaries: true });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/reexport-users`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(['a']);
    } finally {
      await app.close();
    }
  });
});
