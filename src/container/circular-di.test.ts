import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { Container } from './container';
import { Injectable } from '../decorators/injectable.decorator';
import { Inject, Optional } from '../decorators/inject.decorator';
import { Scope } from '../interfaces/provider.interface';
import { forwardRef, forwardRef as coreForwardRef } from '../interfaces/module.interface';
import { forwardRef as commonForwardRef, REQUEST } from '@galaxy-stack/orbit-common';
import { Module } from '../decorators/module.decorator';
import { ModuleScanner, ModuleCompiler } from '../module/module-scanner';
import { ModuleBoundaryError } from '../module/module-boundaries';

// Cyclic dependencies are declared with `any` type annotations plus explicit
// @Inject(forwardRef(...)) tokens: TypeScript's emitDecoratorMetadata would
// otherwise evaluate the class reference before it is initialized (TDZ).

describe('Container — constructor circular DI via forwardRef', () => {
  test('a <-> b with forwardRef on both sides resolve to identical singletons', async () => {
    @Injectable()
    class ServiceA {
      constructor(@Inject(forwardRef(() => ServiceB)) public readonly b: any) {}
      name() { return 'A'; }
    }
    @Injectable()
    class ServiceB {
      constructor(@Inject(forwardRef(() => ServiceA)) public readonly a: any) {}
      name() { return 'B'; }
    }

    const container = new Container();
    container.register(ServiceA);
    container.register(ServiceB);

    const a = await container.resolve(ServiceA);
    const b = await container.resolve(ServiceB);
    expect(a).toBeInstanceOf(ServiceA);
    expect(b).toBeInstanceOf(ServiceB);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
    expect(a.b).toBeInstanceOf(ServiceB);
    expect(b.a).toBeInstanceOf(ServiceA);
    expect(a.name()).toBe('A');
    expect(a.b.name()).toBe('B');
    // Resolving the other entry point yields the same singletons.
    expect(await container.resolve(ServiceB)).toBe(b);
    expect(await container.resolve(ServiceA)).toBe(a);
  });

  test('single-sided forwardRef (only A declares it) still resolves both sides', async () => {
    @Injectable()
    class Alpha {
      constructor(@Inject(forwardRef(() => Beta)) public readonly beta: any) {}
    }
    @Injectable()
    class Beta {
      constructor(@Inject(Alpha) public readonly alpha: any) {}
    }

    const container = new Container();
    container.register(Alpha);
    container.register(Beta);

    const alpha = await container.resolve(Alpha);
    const beta = await container.resolve(Beta);
    expect(alpha.beta).toBe(beta);
    expect(beta.alpha).toBe(alpha);
    expect(alpha.beta).toBeInstanceOf(Beta);
    expect(beta.alpha).toBeInstanceOf(Alpha);
  });

  test('single-sided forwardRef declared on the second provider also resolves', async () => {
    @Injectable()
    class Delta {
      constructor(@Inject(forwardRef(() => Gamma)) public readonly gamma: any) {}
    }
    @Injectable()
    class Gamma {
      constructor(@Inject(Delta) public readonly delta: any) {}
    }

    const container = new Container();
    container.register(Delta);
    container.register(Gamma);

    const gamma = await container.resolve(Gamma);
    const delta = await container.resolve(Delta);
    expect(gamma.delta).toBe(delta);
    expect(delta.gamma).toBe(gamma);
    expect(gamma.delta).toBeInstanceOf(Delta);
    expect(delta.gamma).toBeInstanceOf(Gamma);
  });

  test('forwardRef works when constructed from a factory provider (inject: [forwardRef(...)])', async () => {
    @Injectable()
    class ControllerService {
      constructor(@Inject(forwardRef(() => 'HANDLER')) public readonly handler: any) {}
      run() { return this.handler.go(this); }
    }
    @Injectable()
    class HandlerService {
      constructor(@Inject(ControllerService) public readonly controller: any) {}
      go(caller: any) { return caller === this.controller ? 'ok' : 'mismatch'; }
    }

    const container = new Container();
    container.register(ControllerService);
    container.register({
      provide: 'HANDLER',
      useFactory: (controller: any) => new HandlerService(controller),
      inject: [forwardRef(() => ControllerService)],
    });

    const controllerService = await container.resolve(ControllerService);
    expect(controllerService.handler).toBeInstanceOf(HandlerService);
    expect(controllerService.handler.controller).toBe(controllerService);
    expect(controllerService.run()).toBe('ok');
  });

  test('forwardRef with useExisting alias closes a cycle', async () => {
    @Injectable()
    class Primary {
      constructor(@Inject(forwardRef(() => 'ALIAS')) public readonly second: any) {}
    }
    @Injectable()
    class Other { constructor(@Inject(Primary) public readonly primary: any) {} }

    const container = new Container();
    container.register(Primary);
    container.register(Other);
    container.register({ provide: 'ALIAS', useExisting: Other });

    const primary = await container.resolve(Primary);
    expect(primary.second).toBe(await container.resolve(Other));
    expect(primary.second.primary).toBe(primary);
  });

  test('forwardRef accepts a reference created by @galaxy-stack/orbit-common', async () => {
    @Injectable()
    class A { constructor(@Inject(commonForwardRef(() => B)) public readonly b: any) {} }
    @Injectable()
    class B { constructor(@Inject(coreForwardRef(() => A)) public readonly a: any) {} }

    const container = new Container();
    container.register(A);
    container.register(B);
    const a = await container.resolve(A);
    const b = await container.resolve(B);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
  });

  test('self-reference with forwardRef resolves to the same instance', async () => {
    @Injectable()
    class SelfRef {
      constructor(@Inject(forwardRef(() => SelfRef)) public readonly self: any) {}
      ping() { return 'pong'; }
    }

    const container = new Container();
    container.register(SelfRef);
    const instance = await container.resolve(SelfRef);
    expect(instance.self).toBe(instance);
    expect(instance.self.ping()).toBe('pong');
  });

  test('a 3-way cycle with a forwardRef edge resolves all providers in place', async () => {
    @Injectable()
    class One { constructor(@Inject(forwardRef(() => 'TWO')) public readonly two: any) {} }
    @Injectable()
    class Two { constructor(@Inject('THREE') public readonly three: any) {} }
    @Injectable()
    class Three { constructor(@Inject('ONE') public readonly one: any) {} }

    const container = new Container();
    container.register({ provide: 'ONE', useClass: One });
    container.register({ provide: 'TWO', useClass: Two });
    container.register({ provide: 'THREE', useClass: Three });

    const one = await container.resolve<any>('ONE');
    const two = await container.resolve<any>('TWO');
    const three = await container.resolve<any>('THREE');
    expect(one.two).toBe(two);
    expect(two.three).toBe(three);
    expect(three.one).toBe(one);
    expect(one.two).toBeInstanceOf(Two);
    expect(two.three).toBeInstanceOf(Three);
    expect(three.one).toBeInstanceOf(One);
  });

  test('genuine cycle without forwardRef still throws the circular error', async () => {
    @Injectable()
    class X { constructor(@Inject('TOKEN_Y') public readonly y: any) {} }
    @Injectable()
    class Y { constructor(@Inject('TOKEN_X') public readonly x: any) {} }

    const container = new Container();
    container.register({ provide: 'TOKEN_X', useClass: X });
    container.register({ provide: 'TOKEN_Y', useClass: Y });
    await expect(container.resolve('TOKEN_X')).rejects.toThrow(
      /Circular dependency detected: TOKEN_X -> TOKEN_Y -> TOKEN_X/,
    );
  });

  test('a forwardRef outside the cycle does not make the cycle resolvable', async () => {
    @Injectable()
    class Outer {
      constructor(@Inject(forwardRef(() => 'MIDDLE')) public readonly middle: any) {}
    }
    @Injectable()
    class Middle { constructor(@Inject('INNER') public readonly inner: any) {} }
    @Injectable()
    class Inner { constructor(@Inject('MIDDLE') public readonly middle: any) {} }

    const container = new Container();
    container.register({ provide: 'OUTER', useClass: Outer });
    container.register({ provide: 'MIDDLE', useClass: Middle });
    container.register({ provide: 'INNER', useClass: Inner });
    await expect(container.resolve('OUTER')).rejects.toThrow(/Circular dependency detected/);
  });

  test('unresolvable forwardRef target throws a clear missing-provider error', async () => {
    class Missing {}
    @Injectable()
    class NeedsMissing {
      constructor(@Inject(forwardRef(() => Missing)) public readonly missing: any) {}
    }
    const container = new Container();
    container.register(NeedsMissing);
    await expect(container.resolve(NeedsMissing)).rejects.toThrow(/No provider found for Missing/);
  });

  test('optional forwardRef dependency resolves undefined when target is absent', async () => {
    class Absent {}
    @Injectable()
    class NeedsOptional {
      constructor(@Optional() @Inject(forwardRef(() => Absent)) public readonly absent?: any) {}
    }
    const container = new Container();
    container.register(NeedsOptional);
    const instance = await container.resolve(NeedsOptional);
    expect(instance.absent).toBeUndefined();
  });

  test('request-scoped cyclic providers with forwardRef stay isolated per request', async () => {
    @Injectable({ scope: Scope.REQUEST })
    class ReqOne {
      constructor(@Inject(forwardRef(() => ReqTwo)) public readonly two: any) {}
    }
    @Injectable({ scope: Scope.REQUEST })
    class ReqTwo {
      constructor(@Inject(forwardRef(() => ReqOne)) public readonly one: any) {}
    }

    const container = new Container();
    container.register(ReqOne);
    container.register(ReqTwo);

    const r1 = await container.runWithRequestScope(async () => {
      const one = await container.resolve(ReqOne);
      const two = await container.resolve(ReqTwo);
      return { one, two };
    });
    const r2 = await container.runWithRequestScope(async () => {
      const one = await container.resolve(ReqOne);
      const two = await container.resolve(ReqTwo);
      return { one, two };
    });

    expect(r1.one).toBeInstanceOf(ReqOne);
    expect(r1.one.two).toBe(r1.two);
    expect(r1.two.one).toBe(r1.one);
    expect(r2.one.two).toBe(r2.two);
    expect(r2.two.one).toBe(r2.one);
    expect(r1.one).not.toBe(r2.one);
    expect(r1.two).not.toBe(r2.two);
  });

  test('a cyclic dependency on a REQUEST-scoped provider bubbles scope through forwardRef', async () => {
    @Injectable({ scope: Scope.REQUEST })
    class Requestish {
      constructor(@Inject(forwardRef(() => Singletonish)) public readonly peer: any) {}
    }
    @Injectable()
    class Singletonish {
      constructor(@Inject(forwardRef(() => Requestish)) public readonly req: any) {}
    }
    const container = new Container();
    container.register(Requestish);
    container.register(Singletonish);
    expect(container.getEffectiveScope(Singletonish)).toBe(Scope.REQUEST);
    expect(container.getEffectiveScope(Requestish)).toBe(Scope.REQUEST);
  });

  test('transient providers with forwardRef create fresh instances per resolution', async () => {
    @Injectable({ scope: Scope.TRANSIENT })
    class T1 { constructor(@Inject(forwardRef(() => T2)) public readonly t2: any) {} }
    @Injectable()
    class T2 { constructor() {} }
    const container = new Container();
    container.register(T1);
    container.register(T2);
    const a = await container.resolve(T1);
    const b = await container.resolve(T1);
    expect(a).not.toBe(b);
    expect(a.t2).toBeInstanceOf(T2);
    expect(b.t2).toBeInstanceOf(T2);
  });

  test('forwardRef cycle via class provider + custom token (useClass)', async () => {
    @Injectable()
    class ImplA {
      constructor(@Inject(forwardRef(() => 'B_TOKEN')) public readonly b: any) {}
    }
    @Injectable()
    class ImplB {
      constructor(@Inject('A_TOKEN') public readonly a: any) {}
    }
    const container = new Container();
    container.register({ provide: 'A_TOKEN', useClass: ImplA });
    container.register({ provide: 'B_TOKEN', useClass: ImplB });
    const a = await container.resolve<any>('A_TOKEN');
    const b = await container.resolve<any>('B_TOKEN');
    expect(a).toBeInstanceOf(ImplA);
    expect(b).toBeInstanceOf(ImplB);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
  });
});

describe('Container — property injection with @Inject()', () => {
  test('injects a token into a class property after construction', async () => {
    @Injectable()
    class Consumer {
      @Inject('CONFIG') config!: { env: string };
    }
    const container = new Container();
    container.register({ provide: 'CONFIG', useValue: { env: 'test' } });
    container.register(Consumer);
    const instance = await container.resolve(Consumer);
    expect(instance.config).toEqual({ env: 'test' });
  });

  test('infers the property token from design:type when @Inject() has no argument', async () => {
    @Injectable()
    class Dep { value = 1; }
    @Injectable()
    class Consumer {
      @Inject() dep!: Dep;
    }
    const container = new Container();
    container.register(Dep);
    container.register(Consumer);
    const instance = await container.resolve(Consumer);
    expect(instance.dep).toBe(await container.resolve(Dep));
  });

  test('property injection with forwardRef resolves a cyclic pair (both sides)', async () => {
    @Injectable()
    class PropA {
      @Inject(forwardRef(() => PropB)) b!: any;
    }
    @Injectable()
    class PropB {
      @Inject(forwardRef(() => PropA)) a!: any;
    }
    const container = new Container();
    container.register(PropA);
    container.register(PropB);
    const a = await container.resolve(PropA);
    const b = await container.resolve(PropB);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
    expect(a.b).toBeInstanceOf(PropB);
    expect(b.a).toBeInstanceOf(PropA);
  });

  test('property injection with single-sided forwardRef resolves the cycle', async () => {
    @Injectable()
    class OneSideA {
      @Inject(forwardRef(() => OneSideB)) b!: any;
    }
    @Injectable()
    class OneSideB {
      @Inject(OneSideA) a!: any;
    }
    const container = new Container();
    container.register(OneSideA);
    container.register(OneSideB);
    const a = await container.resolve(OneSideA);
    const b = await container.resolve(OneSideB);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
    expect(a.b).toBeInstanceOf(OneSideB);
    expect(b.a).toBeInstanceOf(OneSideA);
  });

  test('property cycle without forwardRef still throws', async () => {
    @Injectable()
    class P1 { @Inject('P2_TOKEN') p2!: any; }
    @Injectable()
    class P2 { @Inject('P1_TOKEN') p1!: any; }
    const container = new Container();
    container.register({ provide: 'P1_TOKEN', useClass: P1 });
    container.register({ provide: 'P2_TOKEN', useClass: P2 });
    await expect(container.resolve('P1_TOKEN')).rejects.toThrow(/Circular dependency detected/);
  });

  test('constructor and property injection compose on the same class', async () => {
    @Injectable()
    class Svc { tag = 'svc'; }
    @Injectable()
    class Combo {
      @Inject(Svc) svc!: Svc;
      constructor(@Inject('NAME') public readonly name: string) {}
      describe() { return `${this.name}:${this.svc.tag}`; }
    }
    const container = new Container();
    container.register(Svc);
    container.register({ provide: 'NAME', useValue: 'combo' });
    container.register(Combo);
    const instance = await container.resolve(Combo);
    expect(instance.name).toBe('combo');
    expect(instance.svc).toBe(await container.resolve(Svc));
    expect(instance.describe()).toBe('combo:svc');
  });

  test('optional property injection leaves the property untouched when missing', async () => {
    class MissingSvc {}
    @Injectable()
    class OptionalProp {
      @Optional() @Inject(MissingSvc) maybe?: any;
      @Optional() @Inject(forwardRef(() => MissingSvc)) maybeForward?: any;
    }
    const container = new Container();
    container.register(OptionalProp);
    const instance = await container.resolve(OptionalProp);
    expect(instance.maybe).toBeUndefined();
    expect(instance.maybeForward).toBeUndefined();
  });

  test('required property injection throws when the token is missing', async () => {
    @Injectable()
    class NeedsProp {
      @Inject('MISSING_PROP') missing: any;
    }
    const container = new Container();
    container.register(NeedsProp);
    await expect(container.resolve(NeedsProp)).rejects.toThrow(/No provider found for MISSING_PROP/);
  });

  test('property injection makes a provider REQUEST-scoped when the dependency is REQUEST-scoped', async () => {
    @Injectable({ scope: Scope.REQUEST })
    class ReqDep { id = Math.random(); }
    @Injectable()
    class UsesReqProp { @Inject(ReqDep) dep!: ReqDep; }
    const container = new Container();
    container.register(ReqDep);
    container.register(UsesReqProp);
    expect(container.getEffectiveScope(UsesReqProp)).toBe(Scope.REQUEST);
    const r1 = await container.runWithRequestScope(() => container.resolve(UsesReqProp));
    const r2 = await container.runWithRequestScope(() => container.resolve(UsesReqProp));
    expect(r1).not.toBe(r2);
    expect(r1.dep).toBeInstanceOf(ReqDep);
  });

  test('property injection works inside request scope (REQUEST token as property)', async () => {
    @Injectable()
    class RequestHolder {
      @Inject(REQUEST) current: any;
    }
    const container = new Container();
    container.register(RequestHolder);
    const first = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, 'r1');
      return container.resolve(RequestHolder);
    });
    const second = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, 'r2');
      return container.resolve(RequestHolder);
    });
    expect(first.current).toBe('r1');
    expect(second.current).toBe('r2');
  });
});

describe('forwardRef + property injection — modules and boundaries', () => {
  const compile = async (root: any, strict = false) => {
    const container = new Container();
    const scanner = new ModuleScanner();
    const compiler = new ModuleCompiler(container, scanner, { strictModuleBoundaries: strict });
    await compiler.compile(root);
    return { container, scanner, compiler };
  };

  test('module compilation resolves forwardRef cyclic providers', async () => {
    @Injectable()
    class ModA { constructor(@Inject(forwardRef(() => ModB)) public readonly b: any) {} }
    @Injectable()
    class ModB { constructor(@Inject(forwardRef(() => ModA)) public readonly a: any) {} }
    @Module({ providers: [ModA, ModB] })
    class AppModule {}

    const { container } = await compile(AppModule, true);
    const a = await container.resolve(ModA);
    const b = await container.resolve(ModB);
    expect(a.b).toBe(b);
    expect(b.a).toBe(a);
  });

  test('strict boundaries accept forwardRef targets exported by imports', async () => {
    @Injectable()
    class SvcB {}
    @Module({ providers: [SvcB], exports: [SvcB] })
    class ModuleB {}

    @Injectable()
    class SvcA {
      constructor(@Inject(forwardRef(() => SvcB)) public readonly b: any) {}
    }
    @Module({ imports: [ModuleB], providers: [SvcA] })
    class ModuleA {}

    const { container } = await compile(ModuleA, true);
    const a = await container.resolve(SvcA);
    expect(a.b).toBeInstanceOf(SvcB);
  });

  test('strict boundaries still flag non-forwardRef hidden dependencies', async () => {
    @Injectable()
    class Hidden {}
    @Module({ providers: [Hidden], exports: [] })
    class HiddenModule {}

    @Injectable()
    class Consumer {
      constructor(@Inject(forwardRef(() => Hidden)) public readonly hidden: any) {}
    }
    @Module({ imports: [HiddenModule], providers: [Consumer] })
    class ConsumerModule {}

    await expect(compile(ConsumerModule, true)).rejects.toBeInstanceOf(ModuleBoundaryError);
  });

  test('strict boundaries validate property-injected dependencies', async () => {
    @Injectable()
    class Hidden {}
    @Module({ providers: [Hidden], exports: [] })
    class HiddenModule {}

    @Injectable()
    class PropConsumer { @Inject(Hidden) hidden!: any; }
    @Module({ imports: [HiddenModule], providers: [PropConsumer] })
    class ConsumerModule {}

    await expect(compile(ConsumerModule, true)).rejects.toBeInstanceOf(ModuleBoundaryError);
  });

  test('e2e: controller with constructor + property forwardRef cycles serves requests', async () => {
    const { OrbitFactory } = await import('../application/orbit-factory');
    const { Controller } = await import('../decorators/controller.decorator');
    const { Get } = await import('../decorators/http-methods.decorator');

    @Injectable()
    class AlphaService {
      constructor(@Inject(forwardRef(() => BetaService)) public readonly beta: any) {}
      label() { return 'alpha'; }
    }
    @Injectable()
    class BetaService {
      constructor(@Inject(forwardRef(() => AlphaService)) public readonly alpha: any) {}
      label() { return 'beta'; }
    }

    @Controller('cyclic')
    class CyclicController {
      @Inject(forwardRef(() => AlphaService)) alpha!: any;
      constructor(@Inject(forwardRef(() => BetaService)) private readonly beta: any) {}
      @Get()
      inspect() {
        return {
          same: this.alpha.beta === this.beta,
          back: this.beta.alpha === this.alpha,
          labels: [this.alpha.label(), this.beta.label()],
        };
      }
    }

    @Module({ controllers: [CyclicController], providers: [AlphaService, BetaService] })
    class AppModule {}

    const app = await OrbitFactory.create(AppModule, { logger: false, strictModuleBoundaries: true });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/cyclic`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ same: true, back: true, labels: ['alpha', 'beta'] });
    } finally {
      await app.close();
    }
  });
});
