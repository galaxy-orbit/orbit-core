import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { ModuleScanner, ModuleCompiler } from './module-scanner';
import { ModuleBoundaryError, validateModuleBoundaries } from './module-boundaries';
import { Module, Global } from '../decorators/module.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { Inject } from '../decorators/inject.decorator';
import { Optional } from '../decorators/inject.decorator';
import { Container } from '../container/container';
import { APP_GUARD } from '@galaxy-stack/orbit-common';
import type { DynamicModule } from '../interfaces/module.interface';

const compileStrict = async (rootModule: any) => {
  const container = new Container();
  const scanner = new ModuleScanner();
  const compiler = new ModuleCompiler(container, scanner, { strictModuleBoundaries: true });
  await compiler.compile(rootModule);
  return { container, scanner, compiler };
};

describe('Module boundaries — default (flat) behavior', () => {
  test('without strictModuleBoundaries cross-module injection still works', async () => {
    @Injectable()
    class SecretService {}
    @Module({ providers: [SecretService], exports: [SecretService] })
    class SecretModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly secret: SecretService) {}
    }
    @Module({ providers: [ConsumerService] })
    class ConsumerModule {}

    // ConsumerModule does not import SecretModule, but the flat container resolves it.
    @Module({ imports: [SecretModule, ConsumerModule] })
    class RootModule {}

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(RootModule);
    expect(await container.resolve(ConsumerService)).toBeInstanceOf(ConsumerService);
  });
});

describe('validateModuleBoundaries', () => {
  test('allows dependencies declared in the same module', async () => {
    @Injectable()
    class LocalService {}
    @Module({ providers: [LocalService] })
    class LocalModule {}
    await expect(compileStrict(LocalModule)).resolves.toBeDefined();
  });

  test('allows dependencies exported by a directly imported module', async () => {
    @Injectable()
    class SharedService {}
    @Module({ providers: [SharedService], exports: [SharedService] })
    class SharedModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly shared: SharedService) {}
    }
    @Module({ imports: [SharedModule], providers: [ConsumerService] })
    class ConsumerModule {}

    await expect(compileStrict(ConsumerModule)).resolves.toBeDefined();
  });

  test('allows transitive re-export through imports', async () => {
    @Injectable()
    class DeepService {}
    @Module({ providers: [DeepService], exports: [DeepService] })
    class DeepModule {}

    @Module({ imports: [DeepModule], exports: [DeepService] })
    class MidModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly deep: DeepService) {}
    }
    @Module({ imports: [MidModule], providers: [ConsumerService] })
    class ConsumerModule {}

    await expect(compileStrict(ConsumerModule)).resolves.toBeDefined();
  });

  test('allows providers exported by global modules and @Global() modules', async () => {
    @Injectable()
    class GlobalService {}
    @Global()
    @Module({ providers: [GlobalService], exports: [GlobalService] })
    class GlobalModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly g: GlobalService) {}
    }
    @Module({ imports: [GlobalModule], providers: [ConsumerService] })
    class ConsumerModule {}

    await expect(compileStrict(ConsumerModule)).resolves.toBeDefined();
  });

  test('allows dynamic global modules (DatabaseModule/ThrottlerModule/GraphQL style)', async () => {
    @Injectable()
    class GlobalSvc {}
    class DynGlobal {
      static forRoot(): DynamicModule {
        return { module: DynGlobal, global: true, providers: [GlobalSvc], exports: [GlobalSvc] };
      }
    }

    @Controller('x')
    class XController {
      constructor(@Inject(GlobalSvc) public readonly svc: GlobalSvc) {}
      @Get()
      ok() { return { ok: true }; }
    }
    @Module({ imports: [DynGlobal.forRoot()], controllers: [XController] })
    class AppModule {}

    await expect(compileStrict(AppModule)).resolves.toBeDefined();
  });

  test('rejects a provider injecting an unexported provider from an imported module', async () => {
    @Injectable()
    class HiddenService {}
    @Module({ providers: [HiddenService], exports: [] })
    class HiddenModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly hidden: HiddenService) {}
    }
    @Module({ imports: [HiddenModule], providers: [ConsumerService] })
    class ConsumerModule {}

    try {
      await compileStrict(ConsumerModule);
      throw new Error('expected compile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ModuleBoundaryError);
      const err = error as ModuleBoundaryError;
      expect(err.violations).toHaveLength(1);
      expect(err.violations[0]).toMatchObject({
        module: ConsumerModule,
        consumerKind: 'provider',
        consumer: ConsumerService,
        dependency: HiddenService,
      });
      expect(err.message).toContain('ConsumerService');
      expect(err.message).toContain('HiddenService');
      expect(err.message).toContain('@Global()');
    }
  });

  test('rejects controller injecting hidden provider from an imported module', async () => {
    @Injectable()
    class HiddenService {}
    @Module({ providers: [HiddenService], exports: [] })
    class HiddenModule {}

    @Controller('users')
    class UsersController {
      constructor(public readonly hidden: HiddenService) {}
      @Get()
      list() { return []; }
    }
    @Module({ imports: [HiddenModule], controllers: [UsersController] })
    class UsersModule {}

    await expect(compileStrict(UsersModule)).rejects.toThrow(ModuleBoundaryError);
  });

  test('rejects a module importing nothing but injecting another module provider', async () => {
    @Injectable()
    class Elsewhere {}
    @Module({ providers: [Elsewhere], exports: [Elsewhere] })
    class OtherModule {}

    @Injectable()
    class Consumer {
      constructor(public readonly elsewhere: Elsewhere) {}
    }
    @Module({ providers: [Consumer] })
    class LonelyModule {}

    @Module({ imports: [OtherModule, LonelyModule] })
    class RootModule {}

    try {
      await compileStrict(RootModule);
      throw new Error('expected compile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ModuleBoundaryError);
      expect((error as ModuleBoundaryError).violations[0].module).toBe(LonelyModule);
    }
  });

  test('rejects factory provider injecting a non-visible token', async () => {
    @Injectable()
    class HiddenSvc {}
    @Module({ providers: [HiddenSvc] })
    class HiddenModule {}

    @Module({
      imports: [HiddenModule],
      providers: [
        { provide: 'FACTORY', useFactory: (h: any) => h, inject: [HiddenSvc] },
      ],
    })
    class ConsumerModule {}

    try {
      await compileStrict(ConsumerModule);
      throw new Error('expected compile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ModuleBoundaryError);
      expect((error as ModuleBoundaryError).violations[0]).toMatchObject({
        consumerKind: 'provider',
        consumer: 'FACTORY',
        dependency: HiddenSvc,
      });
    }
  });

  test('optional dependencies are exempt from boundary checks', async () => {
    @Injectable()
    class HiddenSvc {}
    @Module({ providers: [HiddenSvc] })
    class HiddenModule {}

    @Injectable()
    class Consumer {
      constructor(@Optional() @Inject(HiddenSvc) public readonly hidden?: HiddenSvc) {}
    }
    @Module({ imports: [HiddenModule], providers: [Consumer] })
    class ConsumerModule {}

    await expect(compileStrict(ConsumerModule)).resolves.toBeDefined();
  });

  test('allows framework tokens (Container, APP_GUARD)', async () => {
    @Controller('c')
    class C {
      constructor(@Inject(Container) public readonly container: Container) {}
      @Get()
      ok() { return {}; }
    }
    @Module({
      controllers: [C],
      providers: [{ provide: APP_GUARD, useValue: { canActivate: () => true } }],
    })
    class AppModule {}

    await expect(compileStrict(AppModule)).resolves.toBeDefined();
  });

  test('reports every violation in one error', async () => {
    @Injectable()
    class A {}
    @Injectable()
    class B {}
    @Module({ providers: [A, B] })
    class HiddenModule {}

    @Injectable()
    class Consumer {
      constructor(public readonly a: A, public readonly b: B) {}
    }
    @Module({ imports: [HiddenModule], providers: [Consumer] })
    class ConsumerModule {}

    try {
      await compileStrict(ConsumerModule);
      throw new Error('expected compile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ModuleBoundaryError);
      const boundaryError = error as ModuleBoundaryError;
      expect(boundaryError.violations).toHaveLength(2);
      expect(boundaryError.message).toContain('(2):');
    }
  });
});

describe('OrbitFactory strictModuleBoundaries option', () => {
  test('default create() still allows cross-module injection (flat container)', async () => {
    const { OrbitFactory } = await import('../application/orbit-factory');
    @Injectable()
    class HiddenA {}
    @Module({ providers: [HiddenA], exports: [HiddenA] })
    class HiddenModA {}
    @Injectable()
    class ConsumerA {
      constructor(public readonly a: HiddenA) {}
    }
    @Module({ providers: [ConsumerA] })
    class ConsumerModA {}
    @Module({ imports: [HiddenModA, ConsumerModA] })
    class RootA {}

    const app = await OrbitFactory.create(RootA, { logger: false });
    expect(await app.getContainer().resolve(ConsumerA)).toBeInstanceOf(ConsumerA);
  });

  test('strictModuleBoundaries: true fails fast with ModuleBoundaryError', async () => {
    const { OrbitFactory } = await import('../application/orbit-factory');
    @Injectable()
    class HiddenB {}
    @Module({ providers: [HiddenB], exports: [] })
    class HiddenModB {}
    @Injectable()
    class ConsumerB {
      constructor(public readonly b: HiddenB) {}
    }
    @Module({ imports: [HiddenModB], providers: [ConsumerB] })
    class ConsumerModB {}

    await expect(
      OrbitFactory.create(ConsumerModB, { logger: false, strictModuleBoundaries: true }),
    ).rejects.toBeInstanceOf(ModuleBoundaryError);
  });

  test('strictModuleBoundaries: true succeeds for a well-formed module graph', async () => {
    const { OrbitFactory } = await import('../application/orbit-factory');
    const { Controller } = await import('../decorators/controller.decorator');
    const { Get } = await import('../decorators/http-methods.decorator');
    @Injectable()
    class SharedC {}
    @Module({ providers: [SharedC], exports: [SharedC] })
    class SharedModC {}
    @Injectable()
    class ConsumerC {
      constructor(public readonly c: SharedC) {}
    }
    @Controller('strict-ok')
    class CController {
      constructor(private readonly consumer: ConsumerC) {}
      @Get()
      ok() { return { ok: true, hasShared: this.consumer.c instanceof SharedC }; }
    }
    @Module({ imports: [SharedModC], controllers: [CController], providers: [ConsumerC] })
    class RootC {}

    const app = await OrbitFactory.create(RootC, { logger: false, strictModuleBoundaries: true });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/strict-ok`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, hasShared: true });
    } finally {
      await app.close();
    }
  });
});
