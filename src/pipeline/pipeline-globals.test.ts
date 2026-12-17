import { describe, test, expect, beforeEach } from 'bun:test';
import 'reflect-metadata';
import { Container } from '../container/container';
import { ExecutionPipeline, createGlobalEnhancerRegistry, type GlobalEnhancerRegistry } from './execution-pipeline';
import { Injectable } from '../decorators/injectable.decorator';
import { UseGuards, UsePipes, UseInterceptors, UseFilters, Catch, BadRequestException, NotFoundException, APP_GUARD, APP_PIPE, APP_INTERCEPTOR, APP_FILTER } from '@galaxy-stack/orbit-common';
import { HttpException } from '../exceptions/http.exception';

const ORDER: string[] = [];

@Injectable()
class FirstGuard {
  canActivate() { ORDER.push('guard:first'); return true; }
}
@Injectable()
class SecondGuard {
  canActivate() { ORDER.push('guard:second'); return true; }
}
@Injectable()
class ControllerGuard {
  canActivate() { ORDER.push('guard:controller'); return true; }
}
@Injectable()
class MethodGuard {
  canActivate() { ORDER.push('guard:method'); return true; }
}

@Injectable()
class AddingInterceptor {
  async intercept(_ctx: any, next: any) {
    const result = await next.handle();
    return { ...result, added: (result.added ?? 0) + 1 };
  }
}
@Injectable()
class OuterInterceptor {
  async intercept(_ctx: any, next: any) {
    const result = await next.handle();
    return { ...result, outer: true };
  }
}

class SuffixPipe {
  constructor(private suffix: string) {}
  transform(value: any) { ORDER.push('pipe:suffix'); return typeof value === 'string' ? value + this.suffix : value; }
}
@Injectable()
class UpperPipe {
  transform(value: any) { ORDER.push('pipe:upper'); return typeof value === 'string' ? value.toUpperCase() : value; }
}

@Catch(BadRequestException)
@Injectable()
class BadRequestFilter {
  catch(error: any) {
    ORDER.push('filter:bad-request');
    return new Response(JSON.stringify({ caught: 'bad-request', message: error.message }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
}

@Catch(NotFoundException)
@Injectable()
class NotFoundFilter {
  catch(error: any) {
    ORDER.push('filter:not-found');
    return new Response(JSON.stringify({ caught: 'not-found', message: error.message }), {
      status: 404, headers: { 'Content-Type': 'application/json' },
    });
  }
}

@Catch()
@Injectable()
class CatchAllFilter {
  catch(error: any) {
    ORDER.push('filter:all');
    return new Response(JSON.stringify({ caught: 'all', message: error.message }), {
      status: 599, headers: { 'Content-Type': 'application/json' },
    });
  }
}

class NoCatchFilter {
  catch(error: any) {
    ORDER.push('filter:no-catch');
    return new Response(JSON.stringify({ caught: 'no-catch', message: error.message }), {
      status: 598, headers: { 'Content-Type': 'application/json' },
    });
  }
}

@Injectable()
class ControllerOnlyPipe {
  transform(value: any) { ORDER.push('pipe:controller'); return value; }
}
@Injectable()
class MethodOnlyPipe {
  transform(value: any) { ORDER.push('pipe:method'); return value; }
}

describe('ExecutionPipeline — ordering, globals and @Catch', () => {
  let container: Container;
  let registry: GlobalEnhancerRegistry;

  beforeEach(() => {
    ORDER.length = 0;
    container = new Container();
    registry = createGlobalEnhancerRegistry();
  });

  const run = (pipeline: ExecutionPipeline, controllerClass: any, handlerFn: () => any) =>
    pipeline.execute(
      new Request('http://localhost/test'),
      controllerClass,
      new controllerClass(),
      controllerClass.prototype.test,
      'test',
      handlerFn
    );

  test('runs guards in global -> controller -> method order', async () => {
    registry.instances.guards.push(FirstGuard, SecondGuard);

    @UseGuards(ControllerGuard)
    class C {
      @UseGuards(MethodGuard)
      test() { return {}; }
    }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => ({ ok: true }));

    expect(res.status).toBe(200);
    expect(ORDER).toEqual(['guard:first', 'guard:second', 'guard:controller', 'guard:method']);
  });

  test('global guard denying returns 403 before handler runs', async () => {
    let handlerRan = false;
    registry.instances.guards.push({ canActivate: () => false });

    class C { test() { return {}; } }
    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { handlerRan = true; return {}; });

    expect(res.status).toBe(403);
    expect(handlerRan).toBe(false);
  });

  test('runs interceptors outermost-global -> controller -> method -> handler', async () => {
    registry.instances.interceptors.push(OuterInterceptor);

    @UseInterceptors(AddingInterceptor)
    class C {
      @UseInterceptors(AddingInterceptor)
      test() { return {}; }
    }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => ({ added: 0 }));

    expect(await res.json()).toEqual({ added: 2, outer: true });
  });

  test('runs pipes in global -> controller -> method -> inline order', async () => {
    registry.instances.pipes.push(SuffixPipe);
    // SuffixPipe needs a constructor arg; use a plain instance instead.
    registry.instances.pipes.length = 0;
    registry.instances.pipes.push(new SuffixPipe('!'));

    @UsePipes(ControllerOnlyPipe)
    class C {
      @UsePipes(MethodOnlyPipe)
      test() { return {}; }
    }

    const pipeline = new ExecutionPipeline(container, registry);
    const instance = new C();
    const value = await pipeline.transformWithPipes(
      'hello',
      { type: 'query', data: 'q' },
      C,
      instance,
      'test',
      [UpperPipe, new SuffixPipe('?')]
    );

    expect(value).toBe('HELLO!?');
    // ORDER records execution at the moment transform() runs; UpperPipe was resolved
    // and executed, SuffixPipe('?') ran inline. (Global SuffixPipe('!') ran first.)
    expect(ORDER.filter(x => x.startsWith('pipe:'))).toEqual([
      'pipe:suffix', 'pipe:controller', 'pipe:method', 'pipe:upper', 'pipe:suffix',
    ]);
  });

  test('hasPipes is true when a global pipe is registered', () => {
    const pipeline = new ExecutionPipeline(container, registry);
    class C { test() { return {}; } }
    expect(pipeline.hasPipes(C as any, 'test')).toBe(false);
    registry.instances.pipes.push(ControllerOnlyPipe);
    expect(pipeline.hasPipes(C as any, 'test')).toBe(true);
  });

  test('@Catch(BadRequestException) filter only handles matching errors', async () => {
    @UseFilters(BadRequestFilter)
    class C { test() { return {}; } }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { throw new BadRequestException('bad'); });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ caught: 'bad-request', message: 'bad' });
  });

  test('@Catch mismatch skips filter and falls through to HttpException mapping', async () => {
    @UseFilters(NotFoundFilter)
    class C { test() { return {}; } }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { throw new BadRequestException('bad'); });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ statusCode: 400, message: 'bad' });
    expect(ORDER).toEqual([]);
  });

  test('@Catch() empty catches everything; no-@Catch filter catches everything', async () => {
    @UseFilters(NotFoundFilter, CatchAllFilter)
    class C { test() { return {}; } }
    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { throw new Error('boom'); });
    expect(res.status).toBe(599);
    expect(await res.json()).toEqual({ caught: 'all', message: 'boom' });

    ORDER.length = 0;
    @UseFilters(NoCatchFilter)
    class D { test() { return {}; } }
    const res2 = await run(pipeline, D, async () => { throw new Error('boom'); });
    expect(res2.status).toBe(598);
    expect(ORDER).toEqual(['filter:no-catch']);
  });

  test('global @Catch filter matches types and skips non-matching', async () => {
    registry.instances.filters.push(BadRequestFilter);

    class C { test() { return {}; } }
    const pipeline = new ExecutionPipeline(container, registry);

    const match = await run(pipeline, C, async () => { throw new BadRequestException('bad'); });
    expect(match.status).toBe(400);
    expect(await match.json()).toEqual({ caught: 'bad-request', message: 'bad' });

    ORDER.length = 0;
    const mismatch = await run(pipeline, C, async () => { throw new NotFoundException('nope'); });
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toEqual({ statusCode: 404, message: 'nope' });
    expect(ORDER).toEqual([]);
  });

  test('global filters run before controller and method filters', async () => {
    registry.instances.filters.push(CatchAllFilter);

    @UseFilters(BadRequestFilter)
    class C {
      @UseFilters(NotFoundFilter)
      test() { return {}; }
    }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { throw new BadRequestException('bad'); });
    expect(res.status).toBe(599);
    expect(ORDER).toEqual(['filter:all']);
  });

  test('filter returning a plain value is serialized through transformToResponse', async () => {
    @Catch()
    class PlainValueFilter {
      catch() { return { fallback: true }; }
    }
    @UseFilters(PlainValueFilter)
    class C { test() { return {}; } }
    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => { throw new Error('x'); });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ fallback: true });
  });

  test('guard/filter classes registered in container are DI-resolved', async () => {
    @Injectable()
    class TokenService { value = 'di-token'; }
    container.register(TokenService);

    @Injectable()
    class DiGuard {
      constructor(private svc: TokenService) {}
      canActivate() { ORDER.push(this.svc.value); return true; }
    }

    @UseGuards(DiGuard)
    class C { test() { return {}; } }

    const pipeline = new ExecutionPipeline(container, registry);
    const res = await run(pipeline, C, async () => ({ ok: true }));
    expect(res.status).toBe(200);
    expect(ORDER).toEqual(['di-token']);
  });

  test('global enhancers can be registered by token (APP_* wrappers)', async () => {
    container.register({ provide: APP_GUARD, useValue: { canActivate: () => false } });
    container.register({ provide: APP_PIPE, useValue: { transform: (v: any) => v } });
    registry.tokens.guards.push(APP_GUARD);
    registry.tokens.pipes.push(APP_PIPE);

    class C { test() { return {}; } }

    const pipeline = new ExecutionPipeline(container, registry);
    expect(pipeline.hasPipes(C as any, 'test')).toBe(true);
    const res = await run(pipeline, C, async () => ({ ok: true }));
    expect(res.status).toBe(403);
  });
});
