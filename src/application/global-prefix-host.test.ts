import { describe, test, expect, afterAll } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory, type OrbitApplication, normalizeGlobalPrefix } from './orbit-factory';
import { Module } from '../decorators/module.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post, All } from '../decorators/http-methods.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { RequestMethod } from '@galaxy-stack/orbit-common';
import { MiddlewareConsumer, type NestModule } from '../middleware/middleware-consumer';
import { parse } from 'node:path';
import { NotFoundException } from '../exceptions/http.exception';
import { Container } from '../container/container';

const apps: OrbitApplication[] = [];
afterAll(async () => { for (const app of apps) await app.close(); });

async function boot(fixture: any, configure?: (app: OrbitApplication) => void) {
  const app = await OrbitFactory.create(fixture, { logger: false });
  configure?.(app);
  await app.listen(0);
  apps.push(app);
  return { app, base: `http://127.0.0.1:${app.port}` };
}

async function get(base: string, path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

// ---------------------------------------------------------------------------
// Global prefix
// ---------------------------------------------------------------------------

@Controller('users')
class PrefixUsersController {
  @Get()
  list() { return { route: 'users-list' }; }

  @Get(':id')
  one() { return { route: 'users-one' }; }
}

@Controller('health')
class PrefixHealthController {
  @Get()
  check() { return { status: 'ok' }; }
}

@Controller('metrics')
class PrefixMetricsController {
  @Get()
  getMetrics() { return { m: 'get' }; }

  @Post()
  postMetrics() { return { m: 'post' }; }
}

@Controller()
class PrefixRootController {
  @Get()
  root() { return { root: true }; }

  @Get('ping')
  ping() { return { pong: true }; }
}

@Module({ controllers: [PrefixUsersController, PrefixHealthController, PrefixMetricsController, PrefixRootController] })
class PrefixModule {}

describe('setGlobalPrefix', () => {
  test('normalizeGlobalPrefix', () => {
    expect(normalizeGlobalPrefix('api')).toBe('/api');
    expect(normalizeGlobalPrefix('/api')).toBe('/api');
    expect(normalizeGlobalPrefix('api/')).toBe('/api');
    expect(normalizeGlobalPrefix('/api/')).toBe('/api');
    expect(normalizeGlobalPrefix('api/v1')).toBe('/api/v1');
    expect(normalizeGlobalPrefix('/')).toBe('');
    expect(normalizeGlobalPrefix('')).toBe('');
    expect(normalizeGlobalPrefix(undefined)).toBe('');
  });

  test('getters default to empty prefix and empty options; setGlobalPrefix is chainable', async () => {
    const app = await OrbitFactory.create(PrefixModule, { logger: false });
    expect(app.getGlobalPrefix()).toBe('');
    expect(app.getGlobalPrefixOptions()).toEqual({});
    const returned = app.setGlobalPrefix('api');
    expect(returned).toBe(app);
    expect(app.getGlobalPrefix()).toBe('/api');
    expect(app.getGlobalPrefixOptions()).toEqual({});
    app.setGlobalPrefix('/v2/', { exclude: ['health'] });
    expect(app.getGlobalPrefix()).toBe('/v2');
    expect(app.getGlobalPrefixOptions()).toEqual({ exclude: ['health'] });
  });

  test('prefixes static, param and root routes; getRoutes() reflects the prefix', async () => {
    const app = await OrbitFactory.create(PrefixModule, { logger: false });
    app.setGlobalPrefix('api');
    const paths = app.getRoutes().map(r => `${r.method} ${r.path}`).sort();
    expect(paths).toEqual([
      'GET /api',
      'GET /api/ping',
      'GET /api/users',
      'GET /api/users/:id',
      'GET /api/health',
      'GET /api/metrics',
      'POST /api/metrics',
    ].sort());

    const { base } = await boot(PrefixModule, (a) => a.setGlobalPrefix('api'));
    expect((await get(base, '/api/users')).body).toEqual({ route: 'users-list' });
    expect((await get(base, '/api/users/7')).body).toEqual({ route: 'users-one' });
    expect((await get(base, '/api/health')).body).toEqual({ status: 'ok' });
    expect((await get(base, '/api')).body).toEqual({ root: true });
    expect((await get(base, '/api/ping')).body).toEqual({ pong: true });
    expect((await get(base, '/users')).status).toBe(404);
    expect((await get(base, '/health')).status).toBe(404);
  });

  test('normalizes prefix written without leading slash and with trailing slash', async () => {
    const { base } = await boot(PrefixModule, (a) => a.setGlobalPrefix('api/'));
    expect((await get(base, '/api/users')).status).toBe(200);
    expect((await get(base, '/api/users/9')).status).toBe(200);
  });

  test('exclude string keeps all methods on that path unprefixed', async () => {
    const { base } = await boot(PrefixModule, (a) =>
      a.setGlobalPrefix('api', { exclude: ['metrics'] })
    );
    expect((await get(base, '/metrics')).body).toEqual({ m: 'get' });
    expect((await get(base, '/metrics', { method: 'POST' })).body).toEqual({ m: 'post' });
    expect((await get(base, '/api/metrics')).status).toBe(404);
    expect((await get(base, '/api/users')).status).toBe(200);
  });

  test('exclude { path, method } is method-scoped; method may be RequestMethod or string or array', async () => {
    const { base } = await boot(PrefixModule, (a) =>
      a.setGlobalPrefix('api', {
        exclude: [
          { path: 'metrics', method: RequestMethod.GET },
          { path: 'users', method: 'post' },
        ],
      })
    );
    // GET /metrics unprefixed, POST /metrics still prefixed
    expect((await get(base, '/metrics')).body).toEqual({ m: 'get' });
    expect((await get(base, '/api/metrics', { method: 'POST' })).body).toEqual({ m: 'post' });
    expect((await get(base, '/metrics', { method: 'POST' })).status).toBe(404);
    // /users has no POST route; GET /api/users remains prefixed
    expect((await get(base, '/api/users')).status).toBe(200);
  });

  test('RequestMethod.ALL / array of methods excludes every method', async () => {
    const { base } = await boot(PrefixModule, (a) =>
      a.setGlobalPrefix('api', {
        exclude: [{ path: 'metrics', method: RequestMethod.ALL }],
      })
    );
    expect((await get(base, '/metrics')).body).toEqual({ m: 'get' });
    expect((await get(base, '/metrics', { method: 'POST' })).body).toEqual({ m: 'post' });
    expect((await get(base, '/api/metrics')).status).toBe(404);
  });

  test('getRoutes paths include prefix but exclude entries keep their base path', async () => {
    const app = await OrbitFactory.create(PrefixModule, { logger: false });
    app.setGlobalPrefix('api', { exclude: ['health'] });
    const paths = app.getRoutes().map(r => `${r.method} ${r.path}`);
    expect(paths).toContain('GET /health');
    expect(paths).not.toContain('GET /api/health');
    expect(paths).toContain('GET /api/users');
  });

  test('composes with URI versioning: prefix -> version -> controller -> method', async () => {
    @Controller({ path: 'users', version: '1' })
    class VersionedUsersController {
      @Get(':id')
      one() { return { v: 1 }; }
    }
    @Controller({ path: 'health', version: '1' })
    class VersionedHealthController {
      @Get()
      check() { return { ok: true }; }
    }
    @Controller({ path: 'health' })
    class UnversionedHealthController {
      @Get()
      check() { return { ok: 'plain' }; }
    }
    @Module({ controllers: [VersionedUsersController, VersionedHealthController, UnversionedHealthController] })
    class VersionPrefixModule {}

    const app = await OrbitFactory.create(VersionPrefixModule, { logger: false });
    app.enableVersioning();
    app.setGlobalPrefix('api', { exclude: ['health'] });
    await app.listen(0);
    apps.push(app);
    const base = `http://127.0.0.1:${app.port}`;

    expect((await get(base, '/api/v1/users/5')).body).toEqual({ v: 1 });
    expect((await get(base, '/v1/users/5')).status).toBe(404);
    // Excluded route keeps URI version prefix but skips the global prefix.
    expect((await get(base, '/v1/health')).status).toBe(200);
    expect((await get(base, '/api/v1/health')).status).toBe(404);
    // Unversioned excluded route stays at /health.
    expect((await get(base, '/health')).status).toBe(200);
  });

  test('exclude path with params/wildcard matches declared pattern', async () => {
    @Controller('things')
    class ThingsController {
      @Get(':id')
      one() { return { one: true }; }
      @Get('special')
      special() { return { special: true }; }
    }
    @Module({ controllers: [ThingsController] })
    class ThingsModule {}
    const { base } = await boot(ThingsModule, (a) =>
      a.setGlobalPrefix('api', { exclude: ['things/special'] })
    );
    expect((await get(base, '/things/special')).body).toEqual({ special: true });
    expect((await get(base, '/api/things/1')).body).toEqual({ one: true });

    // A :param exclusion matches concrete paths too (Nest compiles the exclusion
    // as a path pattern), so both /things/:id and /things/special are excluded.
    const paramExcluded = await boot(ThingsModule, (a) =>
      a.setGlobalPrefix('api', { exclude: ['things/:id'] })
    );
    expect((await get(paramExcluded.base, '/things/1')).body).toEqual({ one: true });
    expect((await get(paramExcluded.base, '/things/special')).body).toEqual({ special: true });
    expect((await get(paramExcluded.base, '/api/things/1')).status).toBe(404);
  });

  test('middleware forRoutes/exclude match served paths including the prefix', async () => {
    const calls: string[] = [];
    @Controller('users')
    class MwUsersController {
      @Get()
      list() { return { ok: true }; }
    }
    @Controller('health')
    class MwHealthController {
      @Get()
      check() { return { ok: true }; }
    }
    @Module({ controllers: [MwUsersController, MwHealthController] })
    class MwPrefixModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer
          .apply(async (req: Request, next: () => Promise<Response>) => {
            calls.push(new URL(req.url).pathname);
            return next();
          })
          .exclude('health')
          .forRoutes('users');
      }
    }
    const { base } = await boot(MwPrefixModule, (a) => a.setGlobalPrefix('api'));
    calls.length = 0;
    await get(base, '/api/users');
    await get(base, '/api/health');
    expect(calls).toEqual(['/api/users']);
  });
});

// ---------------------------------------------------------------------------
// app.get / app.resolve / app.getHttpServer
// ---------------------------------------------------------------------------

@Injectable()
class PrefixGreetService {
  greet() { return 'hello'; }
}

@Module({ controllers: [PrefixUsersController], providers: [PrefixGreetService] })
class DiHelpersModule {}

describe('OrbitApplication DI helpers', () => {
  test('app.get resolves providers; strict mode throws a clear error naming the token', async () => {
    const app = await OrbitFactory.create(DiHelpersModule, { logger: false });
    const svc = await app.get(PrefixGreetService);
    expect(svc).toBeInstanceOf(PrefixGreetService);
    expect(svc.greet()).toBe('hello');
    // Singleton: repeated get() returns the same instance.
    expect(await app.get(PrefixGreetService)).toBe(svc);

    await expect(app.get('MISSING_TOKEN' as any)).rejects.toThrow(/MISSING_TOKEN/);
    expect(await app.get('MISSING_TOKEN' as any, { strict: false })).toBeUndefined();
  });

  test('app.get({ strict: false }) returns undefined for unregistered class tokens', async () => {
    class NeverRegistered {}
    const app = await OrbitFactory.create(DiHelpersModule, { logger: false });
    expect(await app.get(NeverRegistered, { strict: false })).toBeUndefined();
    await expect(app.get(NeverRegistered)).rejects.toThrow(/NeverRegistered/);
  });

  test('app.resolve is an alias of app.get (strict and non-strict)', async () => {
    const app = await OrbitFactory.create(DiHelpersModule, { logger: false });
    expect(await app.resolve(PrefixGreetService)).toBe(await app.get(PrefixGreetService));
    expect(await app.resolve('NOPE' as any, { strict: false })).toBeUndefined();
    await expect(app.resolve('NOPE' as any)).rejects.toThrow(/NOPE/);
  });

  test('getHttpServer returns null before listen and the Bun server object afterwards', async () => {
    const app = await OrbitFactory.create(DiHelpersModule, { logger: false });
    expect(app.getHttpServer()).toBeNull();
    await app.listen(0);
    apps.push(app);
    expect(app.getHttpServer()).toBe(app.getServer());
    expect(app.getHttpServer()).not.toBeNull();
    expect(typeof app.getHttpServer()?.port).toBe('number');
    await app.close();
    expect(app.getHttpServer()).toBeNull();
  });

  test('resolve works for the Container itself and value providers', async () => {
    @Module({ providers: [{ provide: 'CONFIG', useValue: { env: 'test' } }] })
    class ValueModule {}
    const app = await OrbitFactory.create(ValueModule, { logger: false });
    expect(await app.get(Container)).toBe(app.getContainer());
    const config = await app.get<any>('CONFIG' as any);
    expect(config as any).toEqual({ env: 'test' });
  });
});

// ---------------------------------------------------------------------------
// Host-based routing
// ---------------------------------------------------------------------------

@Controller({ path: 'admin', host: 'admin.example.com' })
class AdminHostController {
  @Get()
  dashboard() { return { area: 'admin' }; }

  @Get('stats')
  stats() { return { area: 'admin-stats' }; }
}

@Controller('tenants')
class TenantHostController {
  @Get({ path: 'stats', host: ':sub.example.com' })
  stats(@HostParam('sub') sub: string) { return { tenant: sub }; }

  @Get({ path: 'public', host: '*.example.com' })
  publicInfo() { return { ok: true }; }

  @Get('default')
  defaultTenant() { return { default: true }; }
}

@Controller('plain')
class PlainHostController {
  @Get()
  plain() { return { plain: true }; }
}

@Controller({ path: 'shared', host: 'admin.example.com' })
class SharedHostAdminController {
  @Get()
  admin() { return { who: 'admin' }; }
}

@Controller('shared')
class SharedHostPublicController {
  @Get()
  public() { return { who: 'public' }; }
}

@Controller({ path: 'override', host: 'admin.example.com' })
class HostOverrideController {
  @Get({ path: 'method', host: 'api.example.com' })
  methodOverride() { return { who: 'api' }; }

  @Get('inherited')
  inherited() { return { who: 'admin' }; }
}

@Module({
  controllers: [
    AdminHostController, TenantHostController, PlainHostController,
    SharedHostAdminController, SharedHostPublicController, HostOverrideController,
  ],
})
class HostModule {}

describe('host-based route filtering', () => {
  test('controller-level exact host matches case-insensitively and ignores port; no-match is 404', async () => {
    const { base } = await boot(HostModule);
    expect((await get(base, '/admin', { headers: { Host: 'admin.example.com' } })).body).toEqual({ area: 'admin' });
    expect((await get(base, '/admin/stats', { headers: { Host: 'ADMIN.EXAMPLE.COM:8080' } })).body).toEqual({ area: 'admin-stats' });
    expect((await get(base, '/admin', { headers: { Host: 'other.example.com' } })).status).toBe(404);
    expect((await get(base, '/admin', { headers: { Host: 'sub.admin.example.com' } })).status).toBe(404);
  });

  test('a request without a matching Host does not reach host-restricted routes', async () => {
    const { base } = await boot(HostModule);
    // Requests to 127.0.0.1 send Host: 127.0.0.1:port, which matches nothing here.
    expect((await get(base, '/admin')).status).toBe(404);
    // A Host header override reaches the restricted route.
    const ok = await get(base, '/admin', { headers: { Host: 'admin.example.com' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ area: 'admin' });
  });

  test(':param host matches one label and @HostParam returns the captured value', async () => {
    const { base } = await boot(HostModule);
    const ok = await get(base, '/tenants/stats', { headers: { Host: 'acme.example.com' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ tenant: 'acme' });

    // Multi-label host does not match :sub.example.com
    expect((await get(base, '/tenants/stats', { headers: { Host: 'a.b.example.com' } })).status).toBe(404);
    expect((await get(base, '/tenants/stats', { headers: { Host: 'example.com' } })).status).toBe(404);
  });

  test('wildcard *.example.com matches one or more sub-domain labels, not the apex', async () => {
    const { base } = await boot(HostModule);
    expect((await get(base, '/tenants/public', { headers: { Host: 'a.example.com' } })).status).toBe(200);
    expect((await get(base, '/tenants/public', { headers: { Host: 'a.b.example.com' } })).status).toBe(200);
    expect((await get(base, '/tenants/public', { headers: { Host: 'A.B.EXAMPLE.COM:99' } })).status).toBe(200);
    expect((await get(base, '/tenants/public', { headers: { Host: 'example.com' } })).status).toBe(404);
    expect((await get(base, '/tenants/public', { headers: { Host: 'a.other.com' } })).status).toBe(404);
  });

  test('non-matching host route falls through to the next hostless candidate with the same path', async () => {
    const { base } = await boot(HostModule);
    expect((await get(base, '/shared', { headers: { Host: 'admin.example.com' } })).body).toEqual({ who: 'admin' });
    expect((await get(base, '/shared', { headers: { Host: 'public.example.com' } })).body).toEqual({ who: 'public' });
  });

  test('method-level host overrides controller host', async () => {
    const { base } = await boot(HostModule);
    // Method-level host is api.example.com, not admin.example.com
    expect((await get(base, '/override/method', { headers: { Host: 'api.example.com' } })).body).toEqual({ who: 'api' });
    expect((await get(base, '/override/method', { headers: { Host: 'admin.example.com' } })).status).toBe(404);
    // Inherited route still uses the controller host
    expect((await get(base, '/override/inherited', { headers: { Host: 'admin.example.com' } })).body).toEqual({ who: 'admin' });
    expect((await get(base, '/override/inherited', { headers: { Host: 'api.example.com' } })).status).toBe(404);
  });

  test('hostless routes keep working regardless of Host header', async () => {
    const { base } = await boot(HostModule);
    expect((await get(base, '/plain', { headers: { Host: 'anything.example.com' } })).body).toEqual({ plain: true });
    expect((await get(base, '/tenants/default', { headers: { Host: 'anything.example.com' } })).body).toEqual({ default: true });
    // Hostless route also matches the host of host-restricted routes.
    expect((await get(base, '/plain', { headers: { Host: 'admin.example.com' } })).status).toBe(200);
  });

  test('composes with global prefix: host, path and prefix must all match', async () => {
    const { base } = await boot(HostModule, (a) => a.setGlobalPrefix('api'));
    expect((await get(base, '/api/admin', { headers: { Host: 'admin.example.com' } })).status).toBe(200);
    expect((await get(base, '/api/admin', { headers: { Host: 'other.example.com' } })).status).toBe(404);
    // Prefix is required
    expect((await get(base, '/admin', { headers: { Host: 'admin.example.com' } })).status).toBe(404);
    expect((await get(base, '/api/shared', { headers: { Host: 'public.example.com' } })).body).toEqual({ who: 'public' });
  });

  test('getRoutes exposes host constraints and hostless routes omit it', async () => {
    const app = await OrbitFactory.create(HostModule, { logger: false });
    const routes = app.getRoutes();
    expect(routes.find(r => r.path === '/admin' && r.method === 'GET')?.host).toBe('admin.example.com');
    expect(routes.find(r => r.path === '/tenants/stats')?.host).toBe(':sub.example.com');
    expect(routes.find(r => r.path === '/override/method')?.host).toBe('api.example.com');
    expect(routes.find(r => r.path === '/plain')?.host).toBeUndefined();
  });

  test('composes with header versioning: host, path, method and version all must match', async () => {
    @Controller({ path: 'v', version: '1', host: 'v1.example.com' })
    class HostV1Controller {
      @Get()
      one() { return { v: 1 }; }
    }
    @Controller({ path: 'v', version: '2', host: 'v2.example.com' })
    class HostV2Controller {
      @Get()
      two() { return { v: 2 }; }
    }
    @Module({ controllers: [HostV1Controller, HostV2Controller] })
    class HostVersionModule {}
    const app = await OrbitFactory.create(HostVersionModule, { logger: false });
    app.enableVersioning({ type: 'header', header: 'X-API-Version' });
    await app.listen(0);
    apps.push(app);
    const base = `http://127.0.0.1:${app.port}`;

    const v1 = await get(base, '/v', { headers: { Host: 'v1.example.com', 'X-API-Version': '1' } });
    expect(v1.status).toBe(200);
    expect(v1.body).toEqual({ v: 1 });
    expect((await get(base, '/v', { headers: { Host: 'other.example.com', 'X-API-Version': '1' } })).status).toBe(404);
    expect((await get(base, '/v', { headers: { Host: 'v1.example.com', 'X-API-Version': '2' } })).status).toBe(404);
    expect((await get(base, '/v', { headers: { Host: 'v2.example.com', 'X-API-Version': '2' } })).body).toEqual({ v: 2 });
    expect((await get(base, '/v', { headers: { 'X-API-Version': '2' } })).status).toBe(404);
  });
});

// Imported late to avoid circular metadata ordering in decorator evaluation.
import { HostParam, Get as CommonGet } from '@galaxy-stack/orbit-common';
