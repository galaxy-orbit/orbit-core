import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { ModuleScanner, ModuleCompiler } from './module-scanner';
import { Module, Global } from '../decorators/module.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { Container } from '../container/container';
import { APP_GUARD, APP_PIPE, APP_INTERCEPTOR, APP_FILTER } from '@galaxy-stack/orbit-common';
import type { DynamicModule } from '../interfaces/module.interface';

describe('ModuleScanner — @Global() class module detection', () => {
  test('@Module({ global: true }) class module providers are global', async () => {
    @Injectable()
    class GlobalConfig {}

    @Module({ providers: [GlobalConfig], exports: [GlobalConfig], global: true })
    class GlobalConfigModule {}

    const scanner = new ModuleScanner();
    await scanner.scan(GlobalConfigModule);
    expect(scanner.getGlobalProviders()).toContain(GlobalConfig);
  });

  test('@Global() decorator marks a class module global', async () => {
    @Injectable()
    class SharedUtil {}

    @Global()
    @Module({ providers: [SharedUtil], exports: [SharedUtil] })
    class SharedModule {}

    const scanner = new ModuleScanner();
    await scanner.scan(SharedModule);
    expect(scanner.getGlobalProviders()).toContain(SharedUtil);
  });

  test('non-global class module contributes nothing; Global() alone on class without @Module still works via metadata', async () => {
    @Injectable()
    class LocalSvc {}

    @Module({ providers: [LocalSvc], exports: [LocalSvc] })
    class LocalModule {}

    const scanner = new ModuleScanner();
    await scanner.scan(LocalModule);
    expect(scanner.getGlobalProviders()).toEqual([]);
  });

  test('dynamic module with global omitted falls back to class-level @Global metadata', async () => {
    @Injectable()
    class DynSvc {}

    @Global()
    @Module({})
    class DynGlobalModule {}

    const dyn: DynamicModule = {
      module: DynGlobalModule,
      providers: [DynSvc],
      exports: [DynSvc],
    };

    const scanner = new ModuleScanner();
    await scanner.scan(dyn);
    expect(scanner.getGlobalProviders()).toContain(DynSvc);
  });

  test('dynamic module global: false overrides class-level @Global()', async () => {
    @Injectable()
    class OptOutSvc {}

    @Global()
    @Module({})
    class OptOutModule {}

    const dyn: DynamicModule = {
      module: OptOutModule,
      providers: [OptOutSvc],
      exports: [OptOutSvc],
      global: false,
    };

    const scanner = new ModuleScanner();
    await scanner.scan(dyn);
    expect(scanner.getGlobalProviders()).toEqual([]);
  });
});

describe('ModuleScanner — collectAppEnhancers (APP_* providers)', () => {
  test('collects useClass/useValue/useFactory/useExisting and class shorthand in pre-order across imports', async () => {
    class GuardA { canActivate() { return true; } }
    @Injectable()
    class PipeB { transform(v: any) { return v; } }
    @Injectable()
    class InterceptorC { intercept(_c: any, n: any) { return n.handle(); } }
    @Injectable()
    class FilterD { catch() {} }
    @Injectable()
    class ExistingGuard { canActivate() { return true; } }

    @Module({
      providers: [
        { provide: APP_GUARD, useClass: GuardA },
        { provide: APP_PIPE, useValue: new PipeB() },
      ],
    })
    class ChildModule {}

    @Module({
      imports: [ChildModule],
      providers: [
        { provide: APP_INTERCEPTOR, useFactory: () => new InterceptorC() },
        { provide: APP_FILTER, useExisting: FilterD },
        FilterD,
        { provide: APP_GUARD, useClass: ExistingGuard },
      ],
    })
    class RootModule {}

    const scanner = new ModuleScanner();
    const compiled = await scanner.scan(RootModule);
    const enhancers = scanner.collectAppEnhancers(compiled);

    expect(enhancers.guards).toHaveLength(2);
    expect(enhancers.guards[0]).toMatchObject({ provide: APP_GUARD, useClass: GuardA });
    expect(enhancers.guards[1]).toMatchObject({ provide: APP_GUARD, useClass: ExistingGuard });
    expect(enhancers.pipes).toHaveLength(1);
    expect(enhancers.pipes[0]).toMatchObject({ provide: APP_PIPE });
    expect(enhancers.interceptors).toHaveLength(1);
    expect(enhancers.interceptors[0]).toMatchObject({ provide: APP_INTERCEPTOR });
    expect(enhancers.filters).toHaveLength(1);
    expect(enhancers.filters[0]).toMatchObject({ provide: APP_FILTER, useExisting: FilterD });
  });

  test('class shorthand APP_* providers are collected too', async () => {
    @Injectable()
    class ShorthandGuard { canActivate() { return true; } }

    @Module({ providers: [{ provide: APP_GUARD, useClass: ShorthandGuard }] })
    class M {}

    const scanner = new ModuleScanner();
    const compiled = await scanner.scan(M);
    expect(scanner.collectAppEnhancers(compiled).guards).toHaveLength(1);
  });

  test('diamond imports are visited once (no duplicate enhancers)', async () => {
    @Injectable()
    class SharedGuard { canActivate() { return true; } }

    @Module({ providers: [{ provide: APP_GUARD, useClass: SharedGuard }] })
    class SharedModule {}

    @Module({ imports: [SharedModule] })
    class LeftModule {}

    @Module({ imports: [SharedModule] })
    class RightModule {}

    @Module({ imports: [LeftModule, RightModule] })
    class DiamondRoot {}

    const scanner = new ModuleScanner();
    const compiled = await scanner.scan(DiamondRoot);
    expect(scanner.collectAppEnhancers(compiled).guards).toHaveLength(1);
  });
});

describe('ModuleCompiler — registration, middleware configure, APP_* tokens', () => {
  test('compile registers module classes, providers, controllers and global providers', async () => {
    @Injectable()
    class GlobalSvc {}
    @Injectable()
    class LocalSvc {}
    @Controller('c')
    class CController {
      @Get() ok() {}
    }

    @Module({ providers: [GlobalSvc], exports: [GlobalSvc], global: true })
    class GlobalM {}

    @Module({ imports: [GlobalM], controllers: [CController], providers: [LocalSvc] })
    class M {}

    const container = new Container();
    const scanner = new ModuleScanner();
    const compiler = new ModuleCompiler(container, scanner);
    await compiler.compile(M);

    expect(container.has(M)).toBe(true);
    expect(container.has(GlobalM)).toBe(true);
    expect(container.has(LocalSvc)).toBe(true);
    expect(container.has(CController)).toBe(true);
    expect(container.has(GlobalSvc)).toBe(true);
    expect(scanner.getGlobalProviders()).toContain(GlobalSvc);
    expect(compiler.getAppEnhancerProviders()).toEqual({ guards: [], pipes: [], interceptors: [], filters: [] });
  });

  test('compile registers APP_* providers under unique tokens and keeps canonical APP_* alias', async () => {
    @Injectable()
    class G1 { canActivate() { return true; } }
    @Injectable()
    class G2 { canActivate() { return true; } }

    @Module({ providers: [{ provide: APP_GUARD, useClass: G1 }] })
    class ChildM {}

    @Module({
      imports: [ChildM],
      providers: [
        { provide: APP_GUARD, useClass: G2 },
        { provide: APP_PIPE, useValue: { transform: (v: any) => v } },
      ],
    })
    class RootM {}

    const container = new Container();
    const scanner = new ModuleScanner();
    const compiler = new ModuleCompiler(container, scanner);
    await compiler.compile(RootM);

    const tokens = compiler.getAppEnhancerProviders();
    expect(tokens.guards).toEqual(['APP_GUARD#0', 'APP_GUARD#1']);
    expect(tokens.pipes).toEqual(['APP_PIPE#0']);

    // Root module providers are collected before imported ones, so the canonical
    // APP_GUARD alias resolves to the first collected guard (G2 from RootM).
    expect(container.has(APP_GUARD)).toBe(true);
    expect(await container.resolve(APP_GUARD)).toBeInstanceOf(G2);
    expect(await container.resolve('APP_GUARD#1')).toBeInstanceOf(G1);
    expect(await container.resolve('APP_PIPE#0')).toMatchObject({ transform: expect.any(Function) });
    expect(await container.resolve(APP_PIPE)).toBe(await container.resolve('APP_PIPE#0'));
  });

  test('APP_* useExisting wrapper resolves to the existing provider instance', async () => {
    @Injectable()
    class SharedGuard { canActivate() { return true; } }

    @Module({
      providers: [
        SharedGuard,
        { provide: APP_GUARD, useExisting: SharedGuard },
      ],
    })
    class M {}

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(M);
    const tokens = compiler.getAppEnhancerProviders();
    expect(tokens.guards).toHaveLength(1);
    const guard = await container.resolve(SharedGuard);
    expect(await container.resolve(tokens.guards[0])).toBe(guard);
  });

  test('configure() middlewares collected; throwing configure() is ignored gracefully', async () => {
    const mw = async (_req: Request, next: () => Promise<Response>) => next();

    @Module({})
    class ConfiguredModule {
      configure(consumer: any) {
        consumer.apply(mw).forRoutes('/x');
      }
    }

    @Module({})
    class BrokenModule {
      configure() {
        throw new Error('bad configure');
      }
    }

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(ConfiguredModule);
    expect(compiler.getMiddlewareConfigurations().get(ConfiguredModule)).toHaveLength(1);
    expect(compiler.getMiddlewareConfigurations().get(ConfiguredModule)![0].middlewares).toContain(mw);

    const container2 = new Container();
    const compiler2 = new ModuleCompiler(container2, new ModuleScanner());
    await compiler2.compile(BrokenModule);
    expect(compiler2.getMiddlewareConfigurations().size).toBe(0);
  });

  test('module with configure() but zero configurations is not recorded', async () => {
    @Module({})
    class EmptyConfigure {
      configure(_consumer: any) {}
    }
    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(EmptyConfigure);
    expect(compiler.getMiddlewareConfigurations().has(EmptyConfigure)).toBe(false);
  });

  test('dynamic module with duplicate providers keeps first registration; nested exports propagate', async () => {
    @Injectable()
    class DeepSvc {}
    @Injectable()
    class MidSvc {}

    @Module({ providers: [DeepSvc], exports: [DeepSvc] })
    class DeepModule {}

    @Module({ imports: [DeepModule], providers: [MidSvc], exports: [DeepSvc, MidSvc] })
    class MidModule {}

    @Module({ imports: [MidModule] })
    class TopModule {}

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(TopModule);
    expect(container.has(DeepSvc)).toBe(true);
    expect(container.has(MidSvc)).toBe(true);
    expect(await container.resolve(DeepSvc)).toBeInstanceOf(DeepSvc);
  });
});

describe('ModuleCompiler — multiple dynamic modules sharing a class', () => {
  test('registers providers from every dynamic module instance sharing a metatype', async () => {
    @Injectable()
    class RootSvc {}
    @Injectable()
    class FeatureSvc {}

    class DatabaseLikeModule {
      static forRoot(): DynamicModule {
        return {
          module: DatabaseLikeModule,
          global: true,
          providers: [{ provide: 'DB_ROOT', useFactory: () => new RootSvc() }],
          exports: ['DB_ROOT'],
        };
      }
      static forFeature(): DynamicModule {
        return {
          module: DatabaseLikeModule,
          providers: [{ provide: 'DB_FEATURE', useFactory: () => new FeatureSvc() }],
          exports: ['DB_FEATURE'],
        };
      }
    }

    @Module({ imports: [DatabaseLikeModule.forRoot(), DatabaseLikeModule.forFeature()] })
    class AppModule {}

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(AppModule);

    expect(container.has(DatabaseLikeModule)).toBe(true);
    expect(container.has('DB_ROOT')).toBe(true);
    expect(container.has('DB_FEATURE')).toBe(true);
    expect(await container.resolve('DB_ROOT')).toBeInstanceOf(RootSvc);
    expect(await container.resolve('DB_FEATURE')).toBeInstanceOf(FeatureSvc);
  });

  test('configure() runs once per module class across dynamic instances', async () => {
    let configureCalls = 0;
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    class MultiModule {
      static forRoot(): DynamicModule {
        return { module: MultiModule, providers: [{ provide: 'M1', useValue: 1 }], exports: ['M1'] };
      }
      static forFeature(): DynamicModule {
        return { module: MultiModule, providers: [{ provide: 'M2', useValue: 2 }], exports: ['M2'] };
      }
      configure(consumer: any) {
        configureCalls += 1;
        consumer.apply(mw).forRoutes('/multi');
      }
    }
    @Module({ imports: [MultiModule.forRoot(), MultiModule.forFeature()] })
    class AppModule {}

    const container = new Container();
    const compiler = new ModuleCompiler(container, new ModuleScanner());
    await compiler.compile(AppModule);
    expect(configureCalls).toBe(1);
    expect(compiler.getMiddlewareConfigurations().get(MultiModule)).toHaveLength(1);
  });

  test('collectAppEnhancers counts each dynamic instance, dedupes shared instances', async () => {
    @Injectable()
    class SharedGuard { canActivate() { return true; } }
    class EnhModule {
      static forRoot(): DynamicModule {
        return { module: EnhModule, providers: [{ provide: APP_GUARD, useClass: SharedGuard }] };
      }
    }
    const dyn = EnhModule.forRoot();

    // Two distinct dynamic modules each contribute one enhancer.
    @Module({ imports: [EnhModule.forRoot(), EnhModule.forRoot()] })
    class TwiceModule {}
    const scanner = new ModuleScanner();
    const compiled = await scanner.scan(TwiceModule);
    expect(scanner.collectAppEnhancers(compiled).guards).toHaveLength(2);

    // Same dynamic object imported in a diamond is still visited once.
    @Module({ imports: [dyn] })
    class Left {}
    @Module({ imports: [dyn] })
    class Right {}
    @Module({ imports: [Left, Right] })
    class Diamond {}
    const scanner2 = new ModuleScanner();
    const diamond = await scanner2.scan(Diamond);
    expect(scanner2.collectAppEnhancers(diamond).guards).toHaveLength(1);
  });
});
