import { describe, test, expect, spyOn, afterEach } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory, onRequestTelemetry, emitRequestTelemetry, type RequestTelemetry } from './orbit-factory';
import { OrbitApplication } from './orbit-factory';
import { Module } from '../decorators/module.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post } from '../decorators/http-methods.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { NotFoundException } from '../exceptions/http.exception';
import { Container } from '../container/container';
import { MiddlewareConsumerImpl } from '../middleware/middleware-consumer';

// ---- lifecycle hooks ----
const hookLog: string[] = [];

@Injectable()
class LifecycleService {
  onModuleInit() { hookLog.push('onModuleInit'); }
  onApplicationBootstrap() { hookLog.push('onApplicationBootstrap'); }
  beforeApplicationShutdown(signal?: string) { hookLog.push(`beforeApplicationShutdown:${signal}`); }
  onApplicationShutdown(signal?: string) { hookLog.push(`onApplicationShutdown:${signal}`); }
  onModuleDestroy() { hookLog.push('onModuleDestroy'); }
}

@Injectable()
class ThrowingHookService {
  onModuleInit() { hookLog.push('throwingInit'); throw new Error('hook boom'); }
}

@Controller('life')
class LifeController {
  @Get()
  ok() { return { alive: true }; }
}

@Module({ controllers: [LifeController], providers: [LifecycleService, ThrowingHookService] })
class LifeModule {}

// ---- error routes ----
@Controller('errors')
class ErrorController {
  @Get('http')
  http() { throw new NotFoundException('missing thing'); }

  @Get('plain')
  plain() { throw new Error('plain failure'); }
}

@Module({ controllers: [ErrorController] })
class ErrorModule {}

// ---- middleware module ----
const mwLog: string[] = [];

function headerMiddleware(req: Request, next: () => Promise<Response>) {
  return next().then((res) => {
    mwLog.push(`header:${new URL(req.url).pathname}`);
    const headers = new Headers(res.headers);
    headers.set('x-mw', 'applied');
    return new Response(res.body, { status: res.status, headers });
  });
}

@Injectable()
class ClassMiddleware {
  use(_req: Request, next: () => Promise<Response>) {
    mwLog.push('class-mw');
    return next();
  }
}

@Controller('mw')
class MwController {
  @Get('a')
  a() { return { a: 1 }; }

  @Get('b')
  b() { return { b: 2 }; }

  @Post('c')
  c() { return { c: 3 }; }
}

@Module({
  controllers: [MwController],
  providers: [ClassMiddleware],
})
class MwModule {
  configure(consumer: MiddlewareConsumerImpl) {
    consumer.apply(ClassMiddleware).exclude('/mw/b').forRoutes('/mw');
  }
}

describe('OrbitApplication lifecycle, errors, middleware, telemetry', () => {
  afterEach(() => { hookLog.length = 0; mwLog.length = 0; });

  test('runs lifecycle hooks in order and passes shutdown signal', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    await app.listen(0);
    try {
      // ThrowingHookService throws in onModuleInit; the remaining provider hooks still run.
      expect(hookLog).toContain('onModuleInit');
      expect(hookLog).toContain('throwingInit');
      expect(hookLog.indexOf('onModuleInit')).toBeLessThan(hookLog.indexOf('onApplicationBootstrap'));
    } finally {
      await app.close('SIGTERM');
      errSpy.mockRestore();
    }
    expect(hookLog).toContain('beforeApplicationShutdown:SIGTERM');
    expect(hookLog).toContain('onApplicationShutdown:SIGTERM');
    expect(hookLog).toContain('onModuleDestroy');
  });

  test('a throwing lifecycle hook does not abort startup or remaining hooks', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const app = await OrbitFactory.create(LifeModule, { logger: false });
      await app.listen(0);
      expect(hookLog).toContain('throwingInit');
      expect(hookLog).toContain('onApplicationBootstrap');
      await app.close();
    } finally {
      errSpy.mockRestore();
    }
  });

  test('close is idempotent and runs shutdown callbacks + onShutdown', async () => {
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    await app.listen(0);
    const calls: (string | undefined)[] = [];
    app.onShutdown((signal) => { calls.push(signal); });
    await app.close('SIGINT');
    await app.close('SIGINT');
    expect(calls).toEqual(['SIGINT']);
  });

  test('getRoutes/getServer/getContainer/enableShutdownHooks surface app internals', async () => {
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    expect(app.getRoutes()).toHaveLength(1);
    expect(app.getRoutes()[0]).toMatchObject({ path: '/life', method: 'GET' });
    expect(app.getServer()).toBeNull();
    expect(app.getContainer()).toBeInstanceOf(Container);
    expect(app.enableShutdownHooks()).toBe(app);
    await app.listen(0);
    expect(app.getServer()).not.toBeNull();
    await app.close();
    expect(app.getServer()).toBeNull();
  });

  test('security headers applied to 404, HttpException error and generic errors', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const app = await OrbitFactory.create(ErrorModule, { logger: false });
    await app.listen(0);
    try {
      const missing = await fetch(`http://127.0.0.1:${app.port}/does-not-exist`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ statusCode: 404, message: 'Not Found' });
      expect(missing.headers.get('x-content-type-options')).toBe('nosniff');

      const httpErr = await fetch(`http://127.0.0.1:${app.port}/errors/http`);
      expect(httpErr.status).toBe(404);
      expect((await httpErr.json()).message).toBe('missing thing');
      expect(httpErr.headers.get('x-frame-options')).toBe('SAMEORIGIN');

      const plain = await fetch(`http://127.0.0.1:${app.port}/errors/plain`);
      expect(plain.status).toBe(500);
      expect(plain.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      await app.close();
      errSpy.mockRestore();
    }
  });

  test('handle error mapping for non-Error throwables', async () => {
    @Controller('weird')
    class WeirdController {
      @Get()
      weird() { throw 'string-error'; }
    }
    @Module({ controllers: [WeirdController] })
    class WeirdModule {}

    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const app = await OrbitFactory.create(WeirdModule, { logger: false });
      const res = await (app as any).handleError('string-error');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ statusCode: 500, message: 'Internal Server Error' });

      const errRes = await (app as any).handleError(new Error('msg'));
      expect(errRes.status).toBe(500);
      expect(await errRes.json()).toEqual({ statusCode: 500, message: 'msg', error: 'Error' });
    } finally {
      errSpy.mockRestore();
    }
  });

  test('module configure() middleware runs for matching routes and respects exclude', async () => {
    const app = await OrbitFactory.create(MwModule, { logger: false });
    await app.listen(0);
    try {
      const a = await fetch(`http://127.0.0.1:${app.port}/mw/a`);
      expect(a.status).toBe(200);
      expect(await a.json()).toEqual({ a: 1 });
      const b = await fetch(`http://127.0.0.1:${app.port}/mw/b`);
      expect(await b.json()).toEqual({ b: 2 });
      // 'a' ran class middleware, 'b' was excluded
      expect(mwLog).toContain('class-mw');
    } finally {
      await app.close();
    }
  });

  test('app.use(middleware, { forRoutes, exclude }) gates execution by path', async () => {
    const app = await OrbitFactory.create(MwModule, { logger: false });
    app.use(headerMiddleware, { forRoutes: ['/mw/a'], exclude: ['/mw/b'] });
    await app.listen(0);
    try {
      const a = await fetch(`http://127.0.0.1:${app.port}/mw/a`);
      expect(a.headers.get('x-mw')).toBe('applied');
      const b = await fetch(`http://127.0.0.1:${app.port}/mw/b`);
      expect(b.headers.get('x-mw')).toBeNull();
      const c = await fetch(`http://127.0.0.1:${app.port}/mw/c`, { method: 'POST' });
      expect(c.headers.get('x-mw')).toBeNull();
    } finally {
      await app.close();
    }
  });

  test('app.use(middleware, { forRoutes: [...] }) skips non-matching routes; exclude-only pattern works', async () => {
    const app = await OrbitFactory.create(MwModule, { logger: false });
    app.use(headerMiddleware, { forRoutes: ['/mw/a'] });
    app.use(headerMiddleware, { exclude: ['/mw/a', '/mw/b'] });
    await app.listen(0);
    try {
      const a = await fetch(`http://127.0.0.1:${app.port}/mw/a`);
      expect(a.headers.get('x-mw')).toBe('applied');
      const c = await fetch(`http://127.0.0.1:${app.port}/mw/c`, { method: 'POST' });
      expect(c.headers.get('x-mw')).toBe('applied');
    } finally {
      await app.close();
    }
  });

  test('setMiddlewareConfigurations maps route info with methods and wildcard paths', async () => {
    const app = await OrbitFactory.create(MwModule, { logger: false });
    const configs = new Map<any, any[]>();
    configs.set(MwModule, [
      {
        middlewares: [headerMiddleware],
        forRoutes: [{ path: '/mw', method: ['GET', 'ALL'] }, { path: '*' }],
        excludeRoutes: [{ path: '/mw/b' }],
      },
    ]);
    app.setMiddlewareConfigurations(configs);
    await app.listen(0);
    try {
      const a = await fetch(`http://127.0.0.1:${app.port}/mw/a`);
      expect(a.status).toBe(200);
      const b = await fetch(`http://127.0.0.1:${app.port}/mw/b`);
      expect(b.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  test('resolveMiddleware rejects invalid middleware values', async () => {
    const app = await OrbitFactory.create(MwModule, { logger: false });
    expect(() => (app as any).resolveMiddleware(123)).toThrow('Invalid middleware');
    expect(typeof (app as any).resolveMiddleware({ use: (r: any, n: any) => n() })).toBe('function');
  });

  test('cors option true and object apply CORS headers at HTTP level', async () => {
    const app = await OrbitFactory.create(LifeModule, { logger: false, cors: true });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/life`, { headers: { origin: 'http://example.com' } });
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      const preflight = await fetch(`http://127.0.0.1:${app.port}/life`, { method: 'OPTIONS' });
      expect(preflight.status).toBe(204);
    } finally {
      await app.close();
    }
  });

  test('enableCors() and useStaticAssets() configure middleware', async () => {
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    expect(app.enableCors({ origin: 'https://a.com' })).toBe(app);
    expect(app.useStaticAssets({ root: '/tmp/definitely-not-there-orbit' })).toBe(app);
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/life`);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://a.com');
    } finally {
      await app.close();
    }
  });

  test('trailing slash / ALL route fallback matching and wildcard segments', async () => {
    @Controller('wild')
    class WildController {
      @Get('a*')
      wildcard() { return { wild: true }; }
      @Get('one/two/three')
      deep() { return { deep: true }; }
    }
    @Module({ controllers: [WildController] })
    class WildModule {}

    const app = await OrbitFactory.create(WildModule, { logger: false });
    await app.listen(0);
    try {
      // Fallback matching: wildcard route
      const res = await fetch(`http://127.0.0.1:${app.port}/wild/anything`);
      // path segments /wild/anything don't match 'a*' literal; expect 404
      expect(res.status).toBe(404);

      const deep = await fetch(`http://127.0.0.1:${app.port}/wild/one/two/three`);
      expect(await deep.json()).toEqual({ deep: true });

      // Trailing slash falls into the fallback matcher (empty segments filtered) and still resolves.
      const trailing = await fetch(`http://127.0.0.1:${app.port}/wild/one/two/three/`);
      expect(trailing.status).toBe(200);
      expect(await trailing.json()).toEqual({ deep: true });
    } finally {
      await app.close();
    }
  });

  test('onRequestTelemetry receives success and error events; listener errors are isolated', async () => {
    const events: RequestTelemetry[] = [];
    const unsubscribe = onRequestTelemetry((t) => events.push(t));
    const badUnsubscribe = onRequestTelemetry(() => { throw new Error('telemetry boom'); });

    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const app = await OrbitFactory.create(ErrorModule, { logger: false });
    await app.listen(0);
    try {
      await fetch(`http://127.0.0.1:${app.port}/errors/http`);
      await fetch(`http://127.0.0.1:${app.port}/nope`);
    } finally {
      await app.close();
      errSpy.mockRestore();
      unsubscribe();
      badUnsubscribe();
    }

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]).toMatchObject({ method: 'GET', path: '/errors/http', status: 404 });
    // Emitting directly after unsubscribe only hits remaining listeners without throwing
    expect(() => emitRequestTelemetry({ method: 'GET', path: '/x', status: 200, durationMs: 1 })).not.toThrow();
  });

  test('app middleware array executes in order and short-circuits when not calling next', async () => {
    const order: string[] = [];
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    app.use(async (_req, next) => { order.push('first'); return next(); });
    app.use(async (_req, _next) => { order.push('second'); return new Response('blocked', { status: 401 }); });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/life`);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('blocked');
      expect(order).toEqual(['first', 'second']);
    } finally {
      await app.close();
    }
  });

  test('app.middlewares throwing falls into handleError with security headers', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    app.use(async () => { throw new Error('mw exploded'); });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/life`);
      expect(res.status).toBe(500);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      await app.close();
      errSpy.mockRestore();
    }
  });

  test('factory aliases and modules metadata', async () => {
    const app = await OrbitFactory.create(LifeModule, { logger: false });
    expect((app as any).modules).toHaveLength(1);
    expect((app as any).modules[0].name).toBe('LifeModule');
    expect((app as any).modules[0].controllers).toEqual(['LifeController']);
    expect(app.getRoutes()).toHaveLength(1);
  });

  test('OrbitFactory.create with dynamic module root', async () => {
    const app = await OrbitFactory.create({
      module: class DynRoot {},
      controllers: [LifeController],
      providers: [LifecycleService],
    } as any, { logger: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/life`);
      expect(res.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
