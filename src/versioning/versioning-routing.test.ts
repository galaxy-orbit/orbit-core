/**
 * NestJS v11-compatible API versioning over real HTTP.
 *
 * Boots OrbitFactory apps with app.enableVersioning(...) and exercises the
 * router end to end: URI, header, media-type and custom extractors, array
 * versions, VERSION_NEUTRAL, defaultVersion promotion, method-level overrides,
 * middleware matching on version-stripped paths, and unknown-version 404s.
 */
import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory } from '../application/orbit-factory';
import { Module } from '../decorators/module.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post, All } from '../decorators/http-methods.decorator';
import { Version, VERSION_NEUTRAL, VersioningType } from './versioning';
import type { OrbitApplication } from '../application/orbit-factory';

type HttpResult = { status: number; body: any; text: string; headers: Headers };

async function request(
  app: OrbitApplication,
  path: string,
  init: RequestInit = {}
): Promise<HttpResult> {
  const res = await fetch(`http://127.0.0.1:${app.port}${path}`, init);
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, body, text, headers: res.headers };
}

/** Build the shared Nest-style fixture app (versions as in Nest's e2e AppModule). */
async function createFixture() {
  @Controller('')
  class RootController {
    @Get()
    @Version(['1', '2'])
    root() { return { handler: 'root', versions: ['1', '2'] }; }
  }

  @Controller('users')
  class UsersController {
    @Get()
    @Version('1')
    v1() { return { handler: 'users-v1' }; }

    @Get()
    @Version('2')
    v2() { return { handler: 'users-v2' }; }
  }

  @Controller('multiple')
  class MultipleController {
    @Get()
    @Version(['1', '2'])
    both() { return { handler: 'multiple', versions: ['1', '2'] }; }
  }

  @Controller('neutral')
  @Version(VERSION_NEUTRAL)
  class NeutralController {
    @Get()
    neutral() { return { handler: 'neutral' }; }
  }

  @Controller('plain')
  class PlainController {
    @Get()
    plain() { return { handler: 'plain' }; }
  }

  @Controller({ path: 'option-version', version: '2' })
  class OptionVersionController {
    @Get()
    two() { return { handler: 'option-version-2' }; }
  }

  @Controller('mixed')
  @Version(['1', '2'])
  class MixedController {
    @Get()
    both() { return { handler: 'mixed-both' }; }

    @Get('override')
    @Version('3')
    three() { return { handler: 'mixed-three' }; }

    @Get('neutral')
    @Version(VERSION_NEUTRAL)
    always() { return { handler: 'mixed-neutral' }; }
  }

  @Controller('param')
  class ParamController {
    @Get(':id')
    @Version('2')
    one() { return { handler: 'param-v2' }; }

    @Get(':id')
    @Version('1')
    two() { return { handler: 'param-v1' }; }
  }

  @Controller('post-only')
  class PostOnlyController {
    @Post()
    @Version('2')
    create() { return { handler: 'post-v2' }; }
  }

  @Controller('any')
  class AnyController {
    @Get()
    @Version('1')
    get1() { return { handler: 'any-get-v1' }; }

    @All('everything')
    @Version('2')
    all2() { return { handler: 'any-all-v2' }; }
  }

  @Module({
    controllers: [
      RootController,
      UsersController,
      MultipleController,
      NeutralController,
      PlainController,
      OptionVersionController,
      MixedController,
      ParamController,
      PostOnlyController,
      AnyController,
    ],
  })
  class VersioningFixtureModule {}

  return VersioningFixtureModule;
}

describe('API versioning — URI', () => {
  test('registers versioned paths before the controller path and 404s unknown versions', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    await app.listen(0);
    try {
      expect((await request(app, '/v1/users')).body).toEqual({ handler: 'users-v1' });
      expect((await request(app, '/v2/users')).body).toEqual({ handler: 'users-v2' });
      expect((await request(app, '/v3/users')).status).toBe(404);
      expect((await request(app, '/users')).status).toBe(404);
      // Array versions register one path per version.
      expect((await request(app, '/v1/multiple')).body).toEqual({ handler: 'multiple', versions: ['1', '2'] });
      expect((await request(app, '/v2/multiple')).body).toEqual({ handler: 'multiple', versions: ['1', '2'] });
      // Root controller: /v1 and /v2.
      expect((await request(app, '/v1')).body).toEqual({ handler: 'root', versions: ['1', '2'] });
      expect((await request(app, '/v2')).body).toEqual({ handler: 'root', versions: ['1', '2'] });
      // Controller option version.
      expect((await request(app, '/v2/option-version')).body).toEqual({ handler: 'option-version-2' });
      expect((await request(app, '/v1/option-version')).status).toBe(404);
      // Version neutral and unversioned routes stay at the base path.
      expect((await request(app, '/neutral')).body).toEqual({ handler: 'neutral' });
      expect((await request(app, '/v1/neutral')).status).toBe(404);
      expect((await request(app, '/plain')).body).toEqual({ handler: 'plain' });
      expect((await request(app, '/v1/plain')).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  test('handler @Version overrides controller version; neutral handlers bypass the version segment', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    await app.listen(0);
    try {
      expect((await request(app, '/v1/mixed')).body).toEqual({ handler: 'mixed-both' });
      expect((await request(app, '/v2/mixed')).body).toEqual({ handler: 'mixed-both' });
      expect((await request(app, '/v3/mixed')).status).toBe(404);
      // Method-level override: only /v3/mixed/override.
      expect((await request(app, '/v3/mixed/override')).body).toEqual({ handler: 'mixed-three' });
      expect((await request(app, '/v1/mixed/override')).status).toBe(404);
      expect((await request(app, '/v2/mixed/override')).status).toBe(404);
      // Method-level VERSION_NEUTRAL: base path only, never versioned.
      expect((await request(app, '/mixed/neutral')).body).toEqual({ handler: 'mixed-neutral' });
      expect((await request(app, '/v1/mixed/neutral')).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  test('prefix: false registers bare /1 and /2 paths', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI, prefix: false });
    await app.listen(0);
    try {
      expect((await request(app, '/1/users')).body).toEqual({ handler: 'users-v1' });
      expect((await request(app, '/2/users')).body).toEqual({ handler: 'users-v2' });
      expect((await request(app, '/v1/users')).status).toBe(404);
      expect((await request(app, '/1/plain')).status).toBe(404);
      expect((await request(app, '/neutral')).body).toEqual({ handler: 'neutral' });
    } finally {
      await app.close();
    }
  });

  test('defaultVersion promotes unversioned controllers but never version-neutral ones', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.listen(0);
    try {
      expect((await request(app, '/v1/plain')).body).toEqual({ handler: 'plain' });
      expect((await request(app, '/plain')).status).toBe(404);
      expect((await request(app, '/neutral')).body).toEqual({ handler: 'neutral' });
      expect((await request(app, '/v1/neutral')).status).toBe(404);
      expect((await request(app, '/v1/users')).body).toEqual({ handler: 'users-v1' });
      expect((await request(app, '/v2/users')).body).toEqual({ handler: 'users-v2' });
    } finally {
      await app.close();
    }
  });

  test('enableVersioning() with no arguments enables URI versioning and is chainable', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    expect(app.enableVersioning()).toBe(app);
    expect(app.getVersioningManager()).not.toBeNull();
    expect(app.getVersioningOptions()).toMatchObject({ type: 'uri', prefix: 'v', header: 'X-API-Version' });
    await app.listen(0);
    try {
      expect((await request(app, '/v2/users')).body).toEqual({ handler: 'users-v2' });
    } finally {
      await app.close();
    }
  });

  test('param, POST and ALL routes are version-filtered in the fallback matcher', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    await app.listen(0);
    try {
      expect((await request(app, '/v1/param/hello')).body).toEqual({ handler: 'param-v1' });
      expect((await request(app, '/v2/param/hello')).body).toEqual({ handler: 'param-v2' });
      expect((await request(app, '/v3/param/hello')).status).toBe(404);
      expect((await request(app, '/param/hello')).status).toBe(404);
      const post = await request(app, '/v2/post-only', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(post.body).toEqual({ handler: 'post-v2' });
      expect((await request(app, '/v2/post-only')).status).toBe(404);
      expect((await request(app, '/v2/any/everything')).body).toEqual({ handler: 'any-all-v2' });
      expect((await request(app, '/v1/any/everything')).status).toBe(404);
      expect((await request(app, '/v1/any')).body).toEqual({ handler: 'any-get-v1' });
    } finally {
      await app.close();
    }
  });

  test('without enableVersioning, explicit @Version metadata is ignored (base paths only)', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    await app.listen(0);
    try {
      expect((await request(app, '/users')).status).toBe(200);
      expect((await request(app, '/v1/users')).status).toBe(404);
      expect(app.getVersioningManager()).toBeNull();
    } finally {
      await app.close();
    }
  });

  test('URI middleware forRoutes matches version-stripped paths only for registered routes', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    const seen: string[] = [];
    app.enableVersioning({ type: VersioningType.URI });
    app.use(async (req, next) => {
      seen.push(new URL(req.url).pathname);
      return next();
    }, { forRoutes: ['/users'] });
    await app.listen(0);
    try {
      expect((await request(app, '/v2/users')).status).toBe(200);
      expect(seen).toEqual(['/v2/users']);
      seen.length = 0;
      expect((await request(app, '/v2/plain')).status).toBe(404);
      expect(seen).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('API versioning — HEADER', () => {
  test('extracts the header and does not fall back to defaultVersion when absent', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.HEADER, header: 'X-API-Version' });
    await app.listen(0);
    try {
      const at = (path: string, version?: string) =>
        request(app, path, {
          headers: version === undefined ? {} : { 'X-API-Version': version },
        });
      expect((await at('/users', '1')).body).toEqual({ handler: 'users-v1' });
      expect((await at('/users', '2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/users', '3')).status).toBe(404);
      expect((await at('/users', '')).status).toBe(404);
      expect((await at('/users')).status).toBe(404);
      expect((await at('/multiple', '1')).body).toEqual({ handler: 'multiple', versions: ['1', '2'] });
      expect((await at('/multiple', '2')).body).toEqual({ handler: 'multiple', versions: ['1', '2'] });
      expect((await at('/multiple', '3')).status).toBe(404);
      // Neutral routes answer for any version and for none.
      expect((await at('/neutral', '1')).body).toEqual({ handler: 'neutral' });
      expect((await at('/neutral', '')).body).toEqual({ handler: 'neutral' });
      expect((await at('/neutral')).body).toEqual({ handler: 'neutral' });
      // Unversioned controller still answers when versioning is enabled.
      expect((await at('/plain', '1')).body).toEqual({ handler: 'plain' });
      expect((await at('/plain')).body).toEqual({ handler: 'plain' });
      // Controller option + method override.
      expect((await at('/option-version', '2')).body).toEqual({ handler: 'option-version-2' });
      expect((await at('/option-version', '1')).status).toBe(404);
      expect((await at('/mixed/override', '3')).body).toEqual({ handler: 'mixed-three' });
      expect((await at('/mixed/override', '1')).status).toBe(404);
      expect((await at('/mixed/neutral')).body).toEqual({ handler: 'mixed-neutral' });
      // Param route.
      expect((await at('/param/hello', '2')).body).toEqual({ handler: 'param-v2' });
      expect((await at('/param/hello', '3')).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  test('defaultVersion does not rescue requests without a header', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({
      type: VersioningType.HEADER,
      header: 'X-API-Version',
      defaultVersion: '1',
    });
    await app.listen(0);
    try {
      const at = (path: string, version?: string) =>
        request(app, path, {
          headers: version === undefined ? {} : { 'X-API-Version': version },
        });
      expect((await at('/plain', '1')).body).toEqual({ handler: 'plain' });
      // Plain controller has no version and inherits defaultVersion '1' at registration,
      // so a request without a version must NOT fall back to it (Nest adapter semantics).
      expect((await at('/plain')).status).toBe(404);
      expect((await at('/users', '1')).body).toEqual({ handler: 'users-v1' });
      expect((await at('/users')).status).toBe(404);
      expect((await at('/neutral')).body).toEqual({ handler: 'neutral' });
    } finally {
      await app.close();
    }
  });

  test('header name is configurable and looked up case-insensitively', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.HEADER, header: 'X-Custom-Version' });
    await app.listen(0);
    try {
      expect(
        (await request(app, '/users', { headers: { 'x-custom-version': '2' } })).body
      ).toEqual({ handler: 'users-v2' });
      expect((await request(app, '/users', { headers: { 'X-API-Version': '2' } })).status).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('API versioning — MEDIA_TYPE', () => {
  test('parses Nest key v= as well as legacy parameter and compact forms', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.MEDIA_TYPE, key: 'v=' });
    await app.listen(0);
    try {
      const at = (path: string, accept?: string) =>
        request(app, path, { headers: accept === undefined ? {} : { Accept: accept } });
      expect((await at('/users', 'application/json;v=1')).body).toEqual({ handler: 'users-v1' });
      expect((await at('/users', 'application/json;v=2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/users', 'application/json;v=3')).status).toBe(404);
      expect((await at('/users', 'application/json')).status).toBe(404);
      expect((await at('/users')).status).toBe(404);
      expect((await at('/multiple', 'application/json;v=1')).body).toEqual({ handler: 'multiple', versions: ['1', '2'] });
      expect((await at('/neutral', 'application/json')).body).toEqual({ handler: 'neutral' });
      expect((await at('/plain', 'application/json')).body).toEqual({ handler: 'plain' });
      expect((await at('/param/hello', 'application/json;v=2')).body).toEqual({ handler: 'param-v2' });
    } finally {
      await app.close();
    }
  });

  test('default key accepts ;version=2 and ;version2 forms', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.MEDIA_TYPE });
    await app.listen(0);
    try {
      const at = (path: string, accept: string) => request(app, path, { headers: { Accept: accept } });
      expect((await at('/users', 'application/json; version=2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/users', 'application/json;version2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/users', 'application/json; version=3')).status).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('API versioning — CUSTOM', () => {
  test('uses the extractor and supports string or array results', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({
      type: VersioningType.CUSTOM,
      extractor: (req: Request) => {
        const raw = req.headers.get('x-version');
        if (!raw) return undefined;
        return raw.includes(',') ? raw.split(',') : raw;
      },
    });
    await app.listen(0);
    try {
      const at = (path: string, version?: string) =>
        request(app, path, { headers: version === undefined ? {} : { 'x-version': version } });
      expect((await at('/users', '1')).body).toEqual({ handler: 'users-v1' });
      expect((await at('/users', '2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/users', '3')).status).toBe(404);
      expect((await at('/users')).status).toBe(404);
      // Extractor returning an array intersects handler versions.
      expect((await at('/users', '3,2')).body).toEqual({ handler: 'users-v2' });
      expect((await at('/neutral')).body).toEqual({ handler: 'neutral' });
      expect((await at('/plain')).body).toEqual({ handler: 'plain' });
    } finally {
      await app.close();
    }
  });

  test('a throwing extractor surfaces as a 500 rather than crashing the server', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({
      type: VersioningType.CUSTOM,
      extractor: () => {
        throw new Error('boom-extract');
      },
    });
    await app.listen(0);
    try {
      const res = await request(app, '/users');
      expect(res.status).toBe(500);
    } finally {
      await app.close();
    }
  });
});

describe('API versioning — programmatic inspection', () => {
  test('getRoutes keeps unprefixed paths and exposes explicit version metadata', async () => {
    const Fixture = await createFixture();
    const app = await OrbitFactory.create(Fixture, { logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    const routes = app.getRoutes();
    const users = routes.filter(r => r.path === '/users');
    expect(users.map(r => r.version).sort()).toEqual(['1', '2']);
    const neutral = routes.find(r => r.path === '/neutral');
    expect(neutral?.version).toBe(VERSION_NEUTRAL);
    const option = routes.find(r => r.path === '/option-version');
    expect(option?.version).toBe('2');
  });
});
