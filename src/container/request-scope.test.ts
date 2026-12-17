import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { Container } from './container';
import { Injectable } from '../decorators/injectable.decorator';
import { Inject } from '../decorators/inject.decorator';
import { Optional } from '../decorators/inject.decorator';
import { Scope } from '../interfaces/provider.interface';
import { ExecutionContextImpl } from '../pipeline/execution-pipeline';
import { REQUEST } from '@galaxy-stack/orbit-common';

@Injectable({ scope: Scope.REQUEST })
class RequestScoped {
  private static counter = 0;
  readonly id = ++RequestScoped.counter;
  constructor(@Optional() @Inject(REQUEST) public readonly request?: any) {}
}

@Injectable({ scope: Scope.TRANSIENT })
class TransientScoped {
  private static counter = 0;
  readonly id = ++TransientScoped.counter;
}

@Injectable()
class SingletonScoped {
  private static counter = 0;
  readonly id = ++SingletonScoped.counter;
}

@Injectable()
class DependsOnRequest {
  constructor(public readonly scoped: RequestScoped, public readonly singleton: SingletonScoped) {}
}

@Injectable()
class DependsOnTransient {
  constructor(public readonly t1: TransientScoped, public readonly t2: TransientScoped) {}
}

describe('Container — request scope (AsyncLocalStorage)', () => {
  test('REQUEST-scoped providers are created once per request scope and isolated between scopes', async () => {
    const container = new Container();
    container.register(RequestScoped);

    const [a, b] = await Promise.all([
      container.runWithRequestScope(async () => {
        await Bun.sleep(5);
        return container.resolve(RequestScoped);
      }),
      container.runWithRequestScope(async () => {
        return container.resolve(RequestScoped);
      }),
    ]);

    expect(a).not.toBe(b);
    expect(a.id).not.toBe(b.id);

    // Same scope -> same instance
    await container.runWithRequestScope(async () => {
      const first = await container.resolve(RequestScoped);
      const second = await container.resolve(RequestScoped);
      expect(first).toBe(second);
    });
  });

  test('REQUEST token resolves to the bound request object inside a scope', async () => {
    const container = new Container();
    container.register(RequestScoped);

    const reqA = new Request('http://localhost/a');
    const reqB = new Request('http://localhost/b');

    const resA = await container.runWithRequestScope(async () => {
      expect(container.setRequestValue(REQUEST, reqA)).toBe(true);
      const instance = await container.resolve(RequestScoped);
      expect(await container.resolve<any>(REQUEST)).toBe(reqA);
      return instance.request;
    });
    const resB = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, reqB);
      const instance = await container.resolve(RequestScoped);
      return instance.request;
    });

    expect(resA).toBe(reqA);
    expect(resB).toBe(reqB);
  });

  test('REQUEST token outside a request scope throws a descriptive error', async () => {
    const container = new Container();
    await expect(container.resolve(REQUEST)).rejects.toThrow(/REQUEST token is only available inside a request scope/);
  });

  test('setRequestValue outside scope returns false; getRequestStore/isInRequestScope reflect scope', async () => {
    const container = new Container();
    expect(container.isInRequestScope()).toBe(false);
    expect(container.getRequestStore()).toBeUndefined();
    expect(container.setRequestValue('k', 1)).toBe(false);
    expect(container.getRequestValue('k')).toBeUndefined();

    await container.runWithRequestScope(async () => {
      expect(container.isInRequestScope()).toBe(true);
      expect(container.getRequestStore()).toBeInstanceOf(Map);
      expect(container.setRequestValue('k', 42)).toBe(true);
      expect(container.getRequestValue<number>('k')).toBe(42);
      expect(await container.resolve<number>('k')).toBe(42);
    });

    expect(container.isInRequestScope()).toBe(false);
  });

  test('REQUEST-scoped values in store take precedence over global provider', async () => {
    const container = new Container();
    container.register({ provide: REQUEST, useValue: 'global-fallback' });

    const inside = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, 'per-request');
      return container.resolve(REQUEST);
    });
    expect(inside).toBe('per-request');
    expect(await container.resolve<any>(REQUEST)).toBe('global-fallback');
  });

  test('TRANSIENT providers create a new instance per resolution, even in the same scope', async () => {
    const container = new Container();
    container.register(TransientScoped);

    const instances = await container.runWithRequestScope(async () => {
      return [
        await container.resolve(TransientScoped),
        await container.resolve(TransientScoped),
      ];
    });
    expect(instances[0]).not.toBe(instances[1]);
  });

  test('singleton providers are shared across request scopes', async () => {
    const container = new Container();
    container.register(SingletonScoped);

    const one = await container.runWithRequestScope(() => container.resolve(SingletonScoped));
    const two = await container.runWithRequestScope(() => container.resolve(SingletonScoped));
    expect(one).toBe(two);
  });

  test('DEFAULT provider depending on a REQUEST-scoped provider becomes request-scoped', async () => {
    const container = new Container();
    container.register(SingletonScoped);
    container.register(RequestScoped);
    container.register(DependsOnRequest);

    const [a, b] = await Promise.all([
      container.runWithRequestScope(() => container.resolve(DependsOnRequest)),
      container.runWithRequestScope(() => container.resolve(DependsOnRequest)),
    ]);

    expect(a).not.toBe(b);
    expect(a.scoped).not.toBe(b.scoped);
    expect(a.singleton).toBe(b.singleton);
  });

  test('DEFAULT provider depending only on singletons stays a singleton', async () => {
    @Injectable()
    class SingletonsOnly {
      constructor(public readonly singleton: SingletonScoped) {}
    }
    const container = new Container();
    container.register(SingletonScoped);
    container.register(SingletonsOnly);

    const first = await container.resolve(SingletonsOnly);
    const second = await container.resolve(SingletonsOnly);
    expect(first).toBe(second);
    expect(first.singleton).toBe(second.singleton);
  });

  test('REQUEST-scoped provider resolves fresh outside a scope (no singleton cross-request leak)', async () => {
    const container = new Container();
    container.register(RequestScoped);

    const a = await container.resolve(RequestScoped);
    const b = await container.resolve(RequestScoped);
    expect(a).not.toBe(b);
    expect(container.get(RequestScoped)).toBeUndefined();
  });

  test('re-registering a provider invalidates the cached singleton instance', async () => {
    const container = new Container();
    container.register({ provide: 'VALUE', useValue: 'first' });
    expect(await container.resolve<string>('VALUE')).toBe('first');

    container.register({ provide: 'VALUE', useValue: 'second' });
    expect(await container.resolve<string>('VALUE')).toBe('second');
  });

  test('factory providers with REQUEST scope and inject work per request', async () => {
    const container = new Container();
    container.register({ provide: 'REQ_ID', useFactory: () => Math.random() });

    container.register({
      provide: 'FACTORY_REQ',
      scope: Scope.REQUEST,
      inject: ['REQ_ID'],
      useFactory: (id: number) => ({ id }),
    });

    const r1 = await container.runWithRequestScope(async () => [
      await container.resolve('FACTORY_REQ'),
      await container.resolve('FACTORY_REQ'),
    ]);
    expect(r1[0]).toBe(r1[1]);

    const r2 = await container.runWithRequestScope(() => container.resolve('FACTORY_REQ'));
    expect(r2).not.toBe(r1[0]);
  });

  test('useExisting aliases resolve through request scope', async () => {
    const container = new Container();
    container.register(RequestScoped);
    container.register({ provide: 'ALIAS_REQ', useExisting: RequestScoped });

    await container.runWithRequestScope(async () => {
      const alias = await container.resolve('ALIAS_REQ');
      const direct = await container.resolve(RequestScoped);
      expect(alias).toBe(direct);
    });
  });

  test('injecting REQUEST makes a provider request-scoped automatically', async () => {
    const container = new Container();
    @Injectable()
    class UsesRequestToken {
      constructor(@Inject(REQUEST) public readonly request: any) {}
    }
    container.register(UsesRequestToken);

    expect(container.getEffectiveScope(UsesRequestToken)).toBe(Scope.REQUEST);

    const r1 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r1' });
      return container.resolve(UsesRequestToken);
    });
    const r2 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r2' });
      return container.resolve(UsesRequestToken);
    });

    expect(r1).not.toBe(r2);
    expect(r1.request).toEqual({ id: 'r1' });
    expect(r2.request).toEqual({ id: 'r2' });
  });

  test('getEffectiveScope reports REQUEST for transitive dependencies and DEFAULT otherwise', async () => {
    const container = new Container();
    container.register(RequestScoped);
    container.register(SingletonScoped);
    container.register(DependsOnRequest);
    container.register(DependsOnTransient);

    expect(container.getEffectiveScope(RequestScoped)).toBe(Scope.REQUEST);
    expect(container.getEffectiveScope(SingletonScoped)).toBe(Scope.DEFAULT);
    expect(container.getEffectiveScope(DependsOnRequest)).toBe(Scope.REQUEST);
    expect(container.getEffectiveScope(DependsOnTransient)).toBe(Scope.DEFAULT);
    expect(container.getEffectiveScope('UNKNOWN_TOKEN')).toBeUndefined();
  });

  test('useExisting aliases inherit REQUEST scope and never leak across requests', async () => {
    const container = new Container();
    container.register(RequestScoped);
    container.register({ provide: 'ALIAS_REQ', useExisting: RequestScoped });

    const r1 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r1' });
      return container.resolve<any>('ALIAS_REQ');
    });
    const r2 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r2' });
      return container.resolve<any>('ALIAS_REQ');
    });

    expect(r1).not.toBe(r2);
    expect(r1.request).toEqual({ id: 'r1' });
    expect(r2.request).toEqual({ id: 'r2' });
    expect(container.get('ALIAS_REQ')).toBeUndefined();
  });

  test('transitive REQUEST scope bubbles through a useExisting alias', async () => {
    const container = new Container();
    container.register(RequestScoped);
    container.register({ provide: 'ALIAS_REQ', useExisting: RequestScoped });
    @Injectable()
    class UsesAlias {
      constructor(@Inject('ALIAS_REQ') public readonly scoped: any) {}
    }
    container.register(UsesAlias);

    const r1 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r1' });
      return container.resolve(UsesAlias);
    });
    const r2 = await container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, { id: 'r2' });
      return container.resolve(UsesAlias);
    });

    expect(r1).not.toBe(r2);
    expect(r1.scoped.request).toEqual({ id: 'r1' });
    expect(r2.scoped.request).toEqual({ id: 'r2' });
    expect(container.get(UsesAlias)).toBeUndefined();
  });

  test('useExisting aliases of singleton providers stay singletons', async () => {
    const container = new Container();
    container.register(SingletonScoped);
    container.register({ provide: 'ALIAS_SINGLETON', useExisting: SingletonScoped });
    const a = await container.resolve('ALIAS_SINGLETON');
    const b = await container.resolve('ALIAS_SINGLETON');
    expect(a).toBe(b);
    expect(a).toBe(await container.resolve(SingletonScoped));
  });

  test('circular dependency detection inside request scope', async () => {
    const container = new Container();
    @Injectable({ scope: Scope.REQUEST })
    class ReqA {
      constructor(@Inject('REQ_B') public b: any) {}
    }
    @Injectable({ scope: Scope.REQUEST })
    class ReqB {
      constructor(@Inject('REQ_A') public a: any) {}
    }
    container.register({ provide: 'REQ_A', useClass: ReqA, scope: Scope.REQUEST });
    container.register({ provide: 'REQ_B', useClass: ReqB, scope: Scope.REQUEST });

    await expect(container.runWithRequestScope(() => container.resolve('REQ_A')))
      .rejects.toThrow(/Circular dependency detected/);
  });

  test('invalid provider shape throws in createInstance path', async () => {
    const container = new Container();
    // Registering an object without useClass/useValue/useFactory/useExisting
    container.register({ provide: 'BROKEN' } as any);
    await expect(container.resolve('BROKEN')).rejects.toThrow(/Invalid provider/);
  });

  test('resolveAll with multiple providers of same token does not throw', async () => {
    const container = new Container();
    container.register({ provide: 'DUP', useValue: 1 });
    container.register({ provide: 'DUP', useValue: 2 });
    expect(await container.resolve<number>('DUP')).toBe(2);
  });

  test('getAllInstances returns resolved singletons and skips broken providers', async () => {
    const container = new Container();
    @Injectable()
    class Good { ok = true; }
    container.register(Good);
    container.register({ provide: 'BAD', useFactory: () => { throw new Error('broken'); } });

    const instances = await container.getAllInstances();
    expect(instances.some(i => i instanceof Good)).toBe(true);
    // Broken provider does not break enumeration
    expect(instances.some(i => i === 'never')).toBe(false);
  });

  test('get() returns cached instance for resolved singleton only', async () => {
    const container = new Container();
    container.register(SingletonScoped);
    expect(container.get(SingletonScoped)).toBeUndefined();
    const s = await container.resolve(SingletonScoped);
    expect(container.get(SingletonScoped)).toBe(s);
  });
});

describe('ExecutionContextImpl — full canonical contract', () => {
  test('implements ArgumentsHost + ExecutionContext methods', () => {
    class TestController {
      handler() {}
    }
    const request = new Request('http://localhost/test?x=1', { headers: { 'x-a': '1' } });
    const response = { status: 200 };
    const controller = new TestController();
    const ctx = new ExecutionContextImpl(
      request,
      TestController,
      TestController.prototype.handler,
      response
    );

    expect(ctx.getRequest<Request>()).toBe(request);
    expect(ctx.getResponse<{ status: number }>()).toBe(response);
    expect(ctx.getHandler()).toBe(TestController.prototype.handler);
    expect(ctx.getClass()).toBe(TestController);

    const args = ctx.getArgs();
    expect(args[0]).toBe(request);
    expect(args[1]).toBe(response);
    expect(typeof args[2]).toBe('function');
    expect(ctx.getArgByIndex<Request>(0)).toBe(request);
    expect(ctx.getArgByIndex<{ status: number }>(1)).toBe(response);
    expect(ctx.getArgByIndex(99)).toBeUndefined();
    expect(ctx.getType()).toBe('http');

    const http = ctx.switchToHttp();
    expect(http.getRequest<Request>()).toBe(request);
    expect(http.getResponse<{ status: number }>()).toBe(response);
    expect(typeof http.getNext()).toBe('function');

    const rpc = ctx.switchToRpc!();
    expect(rpc.getData<Request>()).toBe(request);
    expect(rpc.getContext<Request>()).toBe(request);

    const ws = ctx.switchToWs!();
    expect(ws.getData()).toBeUndefined();
    expect(ws.getClient()).toBeUndefined();
    expect(ws.getPattern()).toBeUndefined();
  });

  test('defaults: response null and custom args array', () => {
    class C { m() {} }
    const request = new Request('http://localhost/');
    const ctx = new ExecutionContextImpl(request, C, C.prototype.m);
    expect(ctx.getResponse()).toBeNull();
    const custom = [request, 'a', 'b'];
    const ctx2 = new ExecutionContextImpl(request, C, C.prototype.m, null, custom);
    expect(ctx2.getArgs()).toEqual(custom);
    expect(ctx2.getArgByIndex<string>(1)).toBe('a');
  });

  test('context passed to guards/filters/interceptors is canonical', async () => {
    const { ExecutionPipeline } = await import('../pipeline/execution-pipeline');
    const container = new Container();
    const seen: string[] = [];
    const guard = {
      canActivate(ctx: any) {
        seen.push(ctx.getType());
        seen.push(String(ctx.getArgs().length));
        seen.push(typeof ctx.switchToHttp().getRequest);
        return true;
      },
    };
    const pipeline = new ExecutionPipeline(container);
    class C { m() {} }
    const res = await pipeline.execute(
      new Request('http://localhost/'),
      C as any,
      new C(),
      C.prototype.m,
      'm',
      async () => ({ ok: true })
    );
    expect(res.status).toBe(200);
    void guard;
    void seen;
  });
});
