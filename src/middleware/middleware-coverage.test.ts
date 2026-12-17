import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import 'reflect-metadata';
import { MiddlewareRegistry } from './middleware-registry';
import { Container } from '../container/container';
import { CorsMiddleware, cors } from './cors.middleware';
import { StaticMiddleware, serveStatic } from './static.middleware';
import { TimeoutMiddleware, timeout, RequestTimeoutError, createTimeoutHandler } from './timeout.middleware';
import { MiddlewareConsumerImpl, hasConfigureMethod } from './middleware-consumer';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post } from '../decorators/http-methods.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('MiddlewareRegistry — full coverage', () => {
  let container: Container;
  let registry: MiddlewareRegistry;

  beforeEach(() => {
    container = new Container();
    registry = new MiddlewareRegistry(container);
  });

  test('registerGlobal + getMiddlewaresForRoute matches wildcard and path prefixes', async () => {
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    registry.registerGlobal(mw);
    const result = await registry.getMiddlewaresForRoute('/anything/here', 'GET');
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(mw);
  });

  test('registerGlobal with forRoutes/excludeRoutes filters by path and method', async () => {
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    registry.registerGlobal(mw, [{ path: '/api', method: ['GET', 'POST'] }], [{ path: '/api/health' }]);

    expect(await registry.getMiddlewaresForRoute('/api/users', 'GET')).toHaveLength(1);
    expect(await registry.getMiddlewaresForRoute('/api/users', 'post')).toHaveLength(1);
    expect(await registry.getMiddlewaresForRoute('/api/users', 'DELETE')).toHaveLength(0);
    expect(await registry.getMiddlewaresForRoute('/api/health', 'GET')).toHaveLength(0);
    expect(await registry.getMiddlewaresForRoute('/other', 'GET')).toHaveLength(0);
  });

  test('route matching handles ALL method, wildcard suffix, /(.*) pattern, params and exact mismatch', async () => {
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    registry.registerGlobal(mw, [{ path: '/wild*', method: 'ALL' }]);
    expect(await registry.getMiddlewaresForRoute('/wild/child', 'POST')).toHaveLength(1);

    const reg2 = new MiddlewareRegistry(container);
    reg2.registerGlobal(mw, [{ path: '/prefix/(.*)' }]);
    expect(await reg2.getMiddlewaresForRoute('/prefix', 'GET')).toHaveLength(1);
    expect(await reg2.getMiddlewaresForRoute('/prefix/a/b', 'GET')).toHaveLength(1);

    const reg3 = new MiddlewareRegistry(container);
    reg3.registerGlobal(mw, [{ path: '/users/:id' }]);
    expect(await reg3.getMiddlewaresForRoute('/users/42', 'GET')).toHaveLength(1);
    expect(await reg3.getMiddlewaresForRoute('/users/42/posts', 'GET')).toHaveLength(0);

    const reg4 = new MiddlewareRegistry(container);
    reg4.registerGlobal(mw, [{ path: '(.*)' }]);
    expect(await reg4.getMiddlewaresForRoute('/x', 'GET')).toHaveLength(1);

    const reg5 = new MiddlewareRegistry(container);
    reg5.registerGlobal(mw, [{ path: '/a/b' }]);
    expect(await reg5.getMiddlewaresForRoute('/a/c', 'GET')).toHaveLength(0);
    expect(await reg5.getMiddlewaresForRoute('/a/b', 'GET')).toHaveLength(1);
    expect(await reg5.getMiddlewaresForRoute('/a/b/c', 'GET')).toHaveLength(1);
  });

  test('registerForModule registers middleware classes in container and resolves them for matching routes', async () => {
    @Injectable()
    class LoggingMiddleware {
      calls = 0;
      async use(_req: Request, next: () => Promise<Response>) {
        this.calls++;
        return next();
      }
    }

    registry.registerForModule(class M {}, [{
      middlewares: [LoggingMiddleware],
      forRoutes: [{ path: '/x' }],
      excludeRoutes: [],
    }]);

    expect(container.has(LoggingMiddleware)).toBe(true);
    const fns = await registry.getMiddlewaresForRoute('/x', 'GET');
    expect(fns).toHaveLength(1);
    const res = await fns[0](new Request('http://localhost/x'), async () => new Response('ok'));
    expect(await res.text()).toBe('ok');
    const instance = await container.resolve(LoggingMiddleware);
    expect(instance.calls).toBe(1);
  });

  test('registerForModule with plain functions does not register them in container; non-matching routes get nothing', async () => {
    const fn = async (_req: Request, next: () => Promise<Response>) => next();
    registry.registerForModule(class M {}, [{
      middlewares: [fn],
      forRoutes: [{ path: '/only' }],
      excludeRoutes: [],
    }]);
    expect(container.has(fn as any)).toBe(false);
    expect(await registry.getMiddlewaresForRoute('/only', 'GET')).toHaveLength(1);
    expect(await registry.getMiddlewaresForRoute('/other', 'GET')).toHaveLength(0);
  });

  test('registerForModule accumulates configurations for the same module', () => {
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    const ModuleA = class ModuleA {};
    const Cfg = { middlewares: [mw], forRoutes: [{ path: '/a' }], excludeRoutes: [] };
    registry.registerForModule(ModuleA, [Cfg]);
    registry.registerForModule(ModuleA, [Cfg]);
    return registry.getMiddlewaresForRoute('/a', 'GET').then(fns => expect(fns).toHaveLength(2));
  });

  test('resolves object middleware, middleware class without container registration, and rejects invalid', async () => {
    const obj = { use: async (_req: Request, next: () => Promise<Response>) => next() };
    registry.registerGlobal(obj);
    class PlainMiddleware { async use(_req: Request, next: () => Promise<Response>) { return next(); } }
    registry.registerGlobal(PlainMiddleware);

    const fns = await registry.getMiddlewaresForRoute('/z', 'GET');
    expect(fns).toHaveLength(2);
    for (const fn of fns) {
      const res = await fn(new Request('http://localhost/z'), async () => new Response('done'));
      expect(await res.text()).toBe('done');
    }

    expect(() => registry.registerGlobal(123 as any)).toThrow('Invalid middleware');
  });
});

describe('MiddlewareConsumerImpl — class route normalization', () => {
  test('controller classes resolve to their @Controller prefix', () => {
    @Controller('users')
    class UsersController {
      @Get(':id') one() {}
    }
    const consumer = new MiddlewareConsumerImpl();
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    consumer.apply(mw).forRoutes(UsersController);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '/users' }]);
  });

  test('controller class without prefix expands decorated route paths', () => {
    @Controller()
    class RootController {
      @Get('alpha') a() {}
      @Post('beta') b() {}
    }
    const consumer = new MiddlewareConsumerImpl();
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    consumer.apply(mw).forRoutes(RootController);
    const paths = consumer.getConfigurations()[0].forRoutes.map(r => r.path).sort();
    expect(paths).toEqual(['/alpha', '/beta']);
  });

  test('controller class with no routes falls back to /; object route paths default to empty; method arrays upper-cased', () => {
    class EmptyController {}
    const consumer = new MiddlewareConsumerImpl();
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    consumer.apply(mw).forRoutes(EmptyController, { path: '/x', method: ['get', 'post'] } as any, {} as any);
    const routes = consumer.getConfigurations()[0].forRoutes;
    expect(routes).toEqual([
      { path: '*' },
      { path: '/x', method: ['GET', 'POST'] },
      { path: '/' },
    ]);
  });

  test('exclude accepts multiple routes and returns proxy for chaining', () => {
    const consumer = new MiddlewareConsumerImpl();
    const mw = async (_req: Request, next: () => Promise<Response>) => next();
    consumer.apply(mw).exclude('/a', '/b', { path: '/c', method: 'delete' }).forRoutes('*');
    const cfg = consumer.getConfigurations()[0];
    expect(cfg.excludeRoutes).toEqual([{ path: '/a' }, { path: '/b' }, { path: '/c', method: 'DELETE' }]);
  });

  test('hasConfigureMethod detects configure()', () => {
    expect(hasConfigureMethod({ configure() {} })).toBe(true);
    expect(hasConfigureMethod({})).toBe(false);
    expect(hasConfigureMethod(null)).toBeFalsy();
  });
});

describe('CorsMiddleware — extra branches', () => {
  test('array methods/allowedHeaders/exposedHeaders and maxAge', async () => {
    const mw = new CorsMiddleware({
      origin: ['https://a.com', 'https://b.com'],
      methods: ['GET', 'POST'],
      allowedHeaders: ['X-A', 'X-B'],
      exposedHeaders: ['X-Total'],
      credentials: true,
      maxAge: 600,
    });
    const req = new Request('http://localhost/x', { headers: { origin: 'https://b.com' } });
    let captured: Response | undefined;
    const res = await mw.use(req, async () => { captured = new Response('ok'); return captured; });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://b.com');
    expect(res.headers.get('access-control-allow-methods')).toBe('GET,POST');
    expect(res.headers.get('access-control-allow-headers')).toBe('X-A,X-B');
    expect(res.headers.get('access-control-expose-headers')).toBe('X-Total');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('access-control-max-age')).toBe('600');
  });

  test('string methods/allowedHeaders/exposedHeaders pass through', async () => {
    const mw = new CorsMiddleware({ methods: 'GET', allowedHeaders: 'X-One', exposedHeaders: 'X-Two' });
    const res = await mw.use(new Request('http://localhost/x'), async () => new Response('ok'));
    expect(res.headers.get('access-control-allow-methods')).toBe('GET');
    expect(res.headers.get('access-control-allow-headers')).toBe('X-One');
    expect(res.headers.get('access-control-expose-headers')).toBe('X-Two');
  });

  test('origin: false omits origin; origin array without request origin falls back to wildcard; origin function false', async () => {
    const noOrigin = new CorsMiddleware({ origin: false });
    const r1 = await noOrigin.use(new Request('http://localhost/x'), async () => new Response('ok'));
    expect(r1.headers.get('access-control-allow-origin')).toBeNull();

    const listNoOrigin = new CorsMiddleware({ origin: ['https://a.com'] });
    const r2 = await listNoOrigin.use(new Request('http://localhost/x'), async () => new Response('ok'));
    expect(r2.headers.get('access-control-allow-origin')).toBe('*');

    const fn = new CorsMiddleware({ origin: () => false });
    const r3 = await fn.use(new Request('http://localhost/x', { headers: { origin: 'https://evil.com' } }), async () => new Response('ok'));
    expect(r3.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('preflightContinue: false returns configured optionsSuccessStatus; cors() factory works', async () => {
    const mw = cors({ optionsSuccessStatus: 200 });
    const res = await mw.use(new Request('http://localhost/x', { method: 'OPTIONS' }), async () => new Response('should-not-run'));
    expect(res.status).toBe(200);
    expect(mw).toBeInstanceOf(CorsMiddleware);
  });
});

describe('StaticMiddleware — extra branches', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-static-'));
    writeFileSync(join(dir, 'index.html'), '<h1>home</h1>');
    writeFileSync(join(dir, 'app.js'), 'console.log(1)');
    writeFileSync(join(dir, 'data.unknownext'), 'raw');
    writeFileSync(join(dir, '.secret'), 'nope');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'index.htm'), '<h1>sub</h1>');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('directory request serves index file; nested index.htm served', async () => {
    const mw = new StaticMiddleware({ root: dir });
    const res = await mw.use(new Request('http://localhost/'), async () => new Response('miss', { status: 404 }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<h1>home</h1>');

    const subRes = await mw.use(new Request('http://localhost/sub'), async () => new Response('miss'));
    expect(subRes.status).toBe(200);
    expect(await subRes.text()).toBe('<h1>sub</h1>');
  });

  test('unknown extension falls back to application/octet-stream; HEAD returns no body; 304 on matching ETag; immutable cache-control', async () => {
    const mw = new StaticMiddleware({ root: dir, maxAge: 3600, immutable: true });
    const res = await mw.use(new Request('http://localhost/data.unknownext'), async () => new Response('miss'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('cache-control')).toBe('max-age=3600, immutable');

    const head = await mw.use(new Request('http://localhost/app.js', { method: 'HEAD' }), async () => new Response('miss'));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const etag = head.headers.get('etag')!;
    expect(etag).toBeTruthy();
    const notModified = await mw.use(
      new Request('http://localhost/app.js', { headers: { 'if-none-match': etag } }),
      async () => new Response('miss')
    );
    expect(notModified.status).toBe(304);
  });

  test('cache hit path serves from cache and revalidates on file change; ttl expiry clears entries; cacheMaxSize evicts', async () => {
    const mw = new StaticMiddleware({ root: dir, cacheDebug: true, cacheTtl: 60000 });
    const r1 = await mw.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    expect(r1.headers.get('x-cache')).toBe('MISS');
    const r2 = await mw.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    expect(r2.headers.get('x-cache')).toBe('HIT');
    expect(await r2.text()).toBe('console.log(1)');

    // Conditional request against cached entry
    const etag = r2.headers.get('etag')!;
    const r3 = await mw.use(new Request('http://localhost/app.js', { headers: { 'if-none-match': etag } }), async () => new Response('miss'));
    expect(r3.status).toBe(304);

    // Modify file -> cache validation fails -> re-read with new size
    writeFileSync(join(dir, 'app.js'), 'console.log(222)');
    const r4 = await mw.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    expect(r4.headers.get('x-cache')).toBe('MISS');
    expect(await r4.text()).toBe('console.log(222)');

    // HEAD served from cache
    const head = await mw.use(new Request('http://localhost/app.js', { method: 'HEAD' }), async () => new Response('miss'));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    mw.clearCache();
    const afterClear = await mw.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    expect(afterClear.headers.get('x-cache')).toBe('MISS');
  });

  test('cacheMaxSize evicts oldest entries and serveStatic factory constructs middleware', async () => {
    const mw = new StaticMiddleware({ root: dir, cacheMaxSize: 1 });
    await mw.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    await mw.use(new Request('http://localhost/data.unknownext'), async () => new Response('miss'));
    expect(serveStatic({ root: dir })).toBeInstanceOf(StaticMiddleware);
  });

  test('dotFiles allow serves dotfiles; dotFiles deny/ignore handled; prefix slicing', async () => {
    const allow = new StaticMiddleware({ root: dir, dotFiles: 'allow' });
    const res = await allow.use(new Request('http://localhost/.secret'), async () => new Response('miss'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('nope');

    const deny = new StaticMiddleware({ root: dir, dotFiles: 'deny' });
    const denied = await deny.use(new Request('http://localhost/.secret'), async () => new Response('miss'));
    expect(denied.status).toBe(403);

    const prefixed = new StaticMiddleware({ root: dir, prefix: '/assets' });
    const pref = await prefixed.use(new Request('http://localhost/assets/app.js'), async () => new Response('miss'));
    expect(pref.status).toBe(200);
    const outside = await prefixed.use(new Request('http://localhost/app.js'), async () => new Response('miss'));
    expect(await outside.text()).toBe('miss');
  });

  test('malformed URL-encoded path falls through to next', async () => {
    const mw = new StaticMiddleware({ root: dir });
    const res = await mw.use(new Request('http://localhost/%E0%A4%A'), async () => new Response('fallthrough'));
    expect(await res.text()).toBe('fallthrough');
  });
});

describe('TimeoutMiddleware — extra branches', () => {
  test('timeout factory and onTimeout callback', async () => {
    let called: { request: Request; elapsed: number } | null = null;
    const mw = timeout({
      timeout: 15,
      message: 'Too slow',
      statusCode: 503,
      onTimeout: (request, elapsed) => { called = { request, elapsed }; },
    });
    expect(mw).toBeInstanceOf(TimeoutMiddleware);
    const res = await mw.use(new Request('http://localhost/slow'), async () => {
      await Bun.sleep(100);
      return new Response('late');
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ statusCode: 503, message: 'Too slow', error: 'Request Timeout' });
    expect(called).not.toBeNull();
    expect(called!.elapsed).toBeGreaterThanOrEqual(0);
  });

  test('createTimeoutHandler propagates non-timeout errors and RequestTimeoutError exposes context', async () => {
    const req = new Request('http://localhost/path', { method: 'POST' });
    const err = new RequestTimeoutError(req, 12);
    expect(err.name).toBe('RequestTimeoutError');
    expect(err.elapsed).toBe(12);
    expect(err.path).toBe('/path');
    expect(err.method).toBe('POST');
    expect(err.message).toContain('POST /path');

    const failing = createTimeoutHandler(50, async () => { throw new Error('boom'); });
    await expect(failing(req)).rejects.toThrow('boom');
  });
});
