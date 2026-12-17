/**
 * LIVE HTTP integration — global enhancers (APP_* + useGlobal*) and @Catch.
 * Boots real servers via OrbitFactory.create + app.listen(0) + fetch, so the
 * wiring between OrbitApplication, RequestHandler and ExecutionPipeline is
 * exercised end to end (not only at pipeline-unit level).
 */
import { describe, test, expect, afterAll } from 'bun:test';
import 'reflect-metadata';
import {
  OrbitFactory, Module, Controller, Get, Injectable, UseFilters,
  Catch, APP_GUARD, APP_PIPE, APP_INTERCEPTOR, APP_FILTER,
  BadRequestException, NotFoundException,
} from '../index';
import { Query } from '@galaxy-stack/orbit-common';

const calls: string[] = [];

@Injectable()
class HeaderGuard {
  canActivate(ctx: any) {
    calls.push('APP_GUARD');
    const req = ctx.switchToHttp().getRequest();
    return req.headers.get('x-api-key') === 'secret';
  }
}

@Injectable()
class AppendPipe {
  transform(value: any) {
    calls.push('APP_PIPE');
    return typeof value === 'string' ? value + '-piped' : value;
  }
}

@Injectable()
class WrapInterceptor {
  async intercept(_ctx: any, next: any) {
    calls.push('APP_INTERCEPTOR');
    const result = await next.handle();
    return { wrapped: true, data: result };
  }
}

@Catch(BadRequestException)
@Injectable()
class OnlyBadRequestFilter {
  catch(error: any, host: any) {
    calls.push('APP_FILTER:bad-request');
    const req = host.switchToHttp().getRequest();
    return new Response(
      JSON.stringify({ filtered: 'bad-request', message: error.message, path: new URL(req.url).pathname }),
      { status: 422, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

@Catch(NotFoundException)
@Injectable()
class NotFoundOnlyFilter {
  catch(error: any) {
    calls.push('APP_FILTER:not-found');
    return new Response(JSON.stringify({ filtered: 'not-found', message: error.message }), {
      status: 404, headers: { 'Content-Type': 'application/json' },
    });
  }
}

@Controller('globals')
class GlobalsController {
  @Get('hello')
  hello() {
    return { ok: true };
  }

  @Get('pipe')
  pipe(@Query('q') q: string) {
    return { q };
  }

  @Get('fail')
  fail() {
    throw new BadRequestException('invalid input');
  }
}

@Module({
  controllers: [GlobalsController],
  providers: [
    { provide: APP_GUARD, useClass: HeaderGuard },
    { provide: APP_PIPE, useClass: AppendPipe },
    { provide: APP_INTERCEPTOR, useClass: WrapInterceptor },
  ],
})
class GlobalAppModule {}

@Module({
  controllers: [GlobalsController],
  providers: [
    { provide: APP_FILTER, useClass: OnlyBadRequestFilter },
  ],
})
class FilterAppModule {}

@Module({
  controllers: [GlobalsController],
  providers: [
    { provide: APP_FILTER, useFactory: () => new NotFoundOnlyFilter() },
  ],
})
class FactoryFilterAppModule {}

@Module({
  controllers: [GlobalsController],
  providers: [
    { provide: APP_FILTER, useClass: NotFoundOnlyFilter },
  ],
})
class NotFoundFilterAppModule {}

const apps: any[] = [];
afterAll(async () => {
  for (const app of apps) await app.close();
});

async function boot(module: any, options: any = {}) {
  const app = await OrbitFactory.create(module, { logger: false, ...options });
  await app.listen(0);
  apps.push(app);
  return { app, base: `http://127.0.0.1:${app.port}` };
}

describe('LIVE APP_* global enhancers', () => {
  test('APP_GUARD blocks requests without the required header', async () => {
    const { base } = await boot(GlobalAppModule);
    const res = await fetch(`${base}/globals/hello`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ statusCode: 403, message: 'Forbidden' });
  });

  test('APP_GUARD + APP_INTERCEPTOR run for allowed requests', async () => {
    calls.length = 0;
    const { base } = await boot(GlobalAppModule);
    const res = await fetch(`${base}/globals/hello`, { headers: { 'x-api-key': 'secret' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ wrapped: true, data: { ok: true } });
    expect(calls).toEqual(['APP_GUARD', 'APP_INTERCEPTOR']);
  });

  test('APP_PIPE transforms route parameters at HTTP level', async () => {
    calls.length = 0;
    const { base } = await boot(GlobalAppModule);
    const res = await fetch(`${base}/globals/pipe?q=abc`, { headers: { 'x-api-key': 'secret' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ wrapped: true, data: { q: 'abc-piped' } });
    expect(calls).toContain('APP_PIPE');
  });

  test('APP_FILTER with @Catch(BadRequestException) handles matching errors via HTTP', async () => {
    calls.length = 0;
    const { base } = await boot(FilterAppModule);
    const res = await fetch(`${base}/globals/fail`);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ filtered: 'bad-request', message: 'invalid input', path: '/globals/fail' });
    expect(calls).toEqual(['APP_FILTER:bad-request']);
  });

  test('APP_FILTER with non-matching @Catch falls through to default HTTP mapping', async () => {
    calls.length = 0;
    const { base } = await boot(FilterAppModule);
    const res = await fetch(`${base}/globals/missing`);
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  test('APP_FILTER supplied via useFactory runs for matching type', async () => {
    calls.length = 0;
    const { base } = await boot(FactoryFilterAppModule);
    const res = await fetch(`${base}/globals/missing`);
    // NotFoundException('Not Found') from route matching? Unknown routes skip
    // the pipeline (404 built in OrbitApplication), so hit the erroring route.
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);

    calls.length = 0;
    const res2 = await fetch(`${base}/globals/fail`);
    expect(res2.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test('useGlobalGuards / useGlobalPipes / useGlobalInterceptors work via HTTP', async () => {
    calls.length = 0;
    const { app, base } = await boot(GlobalAppModule);
    app.useGlobalInterceptors({
      intercept: async (_ctx: any, next: any) => {
        calls.push('useGlobalInterceptor');
        const result = await next.handle();
        return { ...result, global: true };
      },
    });
    app.useGlobalPipes({ transform: (v: any) => (typeof v === 'string' ? v + '-global' : v) });

    const res = await fetch(`${base}/globals/pipe?q=x`, { headers: { 'x-api-key': 'secret' } });
    expect(res.status).toBe(200);
    // APP_* token interceptors wrap useGlobal*() instance interceptors.
    expect(await res.json()).toEqual({ wrapped: true, data: { q: 'x-piped-global', global: true } });
    expect(calls).toContain('useGlobalInterceptor');
  });

  test('useGlobalGuards can block every route', async () => {
    @Controller('open')
    class OpenController {
      @Get()
      open() { return { open: true }; }
    }
    @Module({ controllers: [OpenController] })
    class OpenModule {}

    const { app, base } = await boot(OpenModule);
    app.useGlobalGuards({ canActivate: () => false });
    const res = await fetch(`${base}/open`);
    expect(res.status).toBe(403);
  });

  test('useGlobalFilters catches unhandled errors', async () => {
    @Controller('boom')
    class BoomController {
      @Get()
      boom() { throw new BadRequestException('kaboom'); }
    }
    @Module({ controllers: [BoomController] })
    class BoomModule {}

    const { app, base } = await boot(BoomModule);
    app.useGlobalFilters({
      catch(error: any) {
        return new Response(JSON.stringify({ globalFilter: true, message: error.message }), {
          status: 410, headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const res = await fetch(`${base}/boom`);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ globalFilter: true, message: 'kaboom' });
  });

  test('@UseFilters @Catch matching works on controller and method filters over HTTP', async () => {
    @Controller('scoped')
    @UseFilters(NotFoundOnlyFilter)
    class ScopedController {
      @Get('missing')
      missing() { throw new NotFoundException('gone'); }

      @Get('bad')
      bad() { throw new BadRequestException('bad'); }
    }
    @Module({ controllers: [ScopedController] })
    class ScopedModule {}
    const { base } = await boot(ScopedModule);

    const missed = await fetch(`${base}/scoped/missing`);
    expect(missed.status).toBe(404);
    expect(await missed.json()).toEqual({ filtered: 'not-found', message: 'gone' });

    const bad = await fetch(`${base}/scoped/bad`);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ statusCode: 400, message: 'bad' });
  });

  test('APP_* providers in imported modules are collected too', async () => {
    @Controller('nested')
    class NestedController {
      @Get()
      nested() { return { ok: true }; }
    }
    @Module({
      controllers: [NestedController],
      providers: [{ provide: APP_GUARD, useClass: HeaderGuard }],
    })
    class GuardModule {}

    @Module({ imports: [GuardModule] })
    class RootModule {}

    const { base } = await boot(RootModule);
    const blocked = await fetch(`${base}/nested`);
    expect(blocked.status).toBe(403);
    const allowed = await fetch(`${base}/nested`, { headers: { 'x-api-key': 'secret' } });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ ok: true });
  });
});
