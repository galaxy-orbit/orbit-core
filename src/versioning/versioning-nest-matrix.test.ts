/**
 * NestJS v11 versioning e2e parity matrix (supplements versioning-routing.test.ts).
 *
 * Uses the exact controller shapes from Nest's integration/versioning fixtures
 * (AppV1/AppV2, MultipleVersion, NoVersioning, VersionNeutral, Override,
 * OverridePartial, Middleware*) and mirrors the assertions of Nest's
 * uri/header/media-type/custom e2e specs, including the global defaultVersion
 * suites and middleware bound to controller classes.
 *
 * Intentionally NOT mirrored (not applicable to Orbit today):
 *  - global prefix + excluded route cases (Orbit has no setGlobalPrefix());
 *  - host-based versioning (Orbit has no host routing);
 *  - Express vs Fastify duplicate suites (Orbit has a single Bun.serve runtime).
 */
import { describe, test, expect, afterAll } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory, type OrbitApplication } from '../application/orbit-factory';
import { Module } from '../decorators/module.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get, Head, Options, All } from '../decorators/http-methods.decorator';
import { Version, VERSION_NEUTRAL, VersioningType, type VersioningOptions } from './versioning';
import type { MiddlewareConsumer } from '../middleware/middleware-consumer';

// ---------------------------------------------------------------------------
// Controllers mirroring Nest v11 integration/versioning/src/*.controller.ts
// ---------------------------------------------------------------------------

@Controller({ version: '1' })
class AppV1Controller {
  @Get('/')
  helloWorldV1() { return 'Hello World V1!'; }

  @Get('/:param/hello')
  paramV1() { return 'Parameter V1!'; }
}

@Controller({ version: '2' })
class AppV2Controller {
  @Get('/')
  helloWorldV2() { return 'Hello World V2!'; }

  @Get('/:param/hello')
  paramV2() { return 'Parameter V2!'; }
}

@Controller({ version: ['1', '2'] })
class MultipleVersionController {
  @Get('/multiple')
  multiple() { return 'Multiple Versions 1 or 2'; }
}

@Controller('foo')
class NoVersioningController {
  @Get('/bar')
  helloFoo() { return 'Hello FooBar!'; }
}

@Controller({ version: VERSION_NEUTRAL })
class VersionNeutralController {
  @Get('/neutral')
  neutral() { return 'Neutral'; }
}

@Controller()
class OverrideController {
  @Version('1')
  @Get('/override')
  overrideV1() { return 'Override Version 1'; }

  @Version('2')
  @Get('/override')
  overrideV2() { return 'Override Version 2'; }
}

@Controller({ version: '1' })
class OverridePartialController {
  @Get('/override-partial')
  overridePartialV1() { return 'Override Partial Version 1'; }

  @Version('2')
  @Get('/override-partial')
  overridePartialV2() { return 'Override Partial Version 2'; }
}

@Module({
  controllers: [
    AppV1Controller,
    AppV2Controller,
    MultipleVersionController,
    NoVersioningController,
    VersionNeutralController,
    OverrideController,
    OverridePartialController,
  ],
})
class NestFixtureModule {}

@Controller({ path: 'middleware', version: '1' })
class MiddlewareController {
  @Get('/')
  hello() { return 'Hello from "MiddlewareController"!'; }

  @Version('2')
  @Get('/override')
  helloV2() { return 'Hello from "MiddlewareController"!'; }
}

@Controller({ version: ['1', '2'], path: 'middleware' })
class MultipleMiddlewareVersionController {
  @Get('/multiple')
  multiple() { return 'Multiple Versions 1 or 2'; }
}

@Controller({ path: 'middleware', version: VERSION_NEUTRAL })
class VersionNeutralMiddlewareController {
  @Get('/neutral')
  neutral() { return 'Neutral'; }
}

const MIDDLEWARE_RESPONSE = 'Hello from middleware function!';

@Module({
  controllers: [
    MiddlewareController,
    MultipleMiddlewareVersionController,
    VersionNeutralMiddlewareController,
  ],
})
class MiddlewareFixtureModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(async (_req: Request, _next: () => Promise<Response>) => new Response(MIDDLEWARE_RESPONSE))
      .forRoutes(
        MiddlewareController,
        MultipleMiddlewareVersionController,
        VersionNeutralMiddlewareController
      );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const apps: OrbitApplication[] = [];
afterAll(async () => {
  for (const app of apps) await app.close();
});

async function boot(fixture: any, versioning?: VersioningOptions) {
  const app = await OrbitFactory.create(fixture, { logger: false });
  if (versioning) app.enableVersioning(versioning);
  await app.listen(0);
  apps.push(app);
  return { app, base: `http://127.0.0.1:${app.port}` };
}

type Res = { status: number; body: any };
async function get(base: string, path: string, headers: Record<string, string> = {}): Promise<Res> {
  const res = await fetch(base + path, { headers });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function expectMatrix(
  base: string,
  cases: Array<[path: string, headers: Record<string, string>, expected: number | string]>
) {
  for (const [path, headers, expected] of cases) {
    const res = await get(base, path, headers);
    if (typeof expected === 'number') {
      expect({ path, headers, status: res.status }).toEqual({ path, headers, status: expected });
    } else {
      expect({ path, headers, status: res.status, body: res.body }).toEqual({
        path,
        headers,
        status: 200,
        body: expected,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// URI versioning (mirrors Nest uri-versioning.spec.ts)
// ---------------------------------------------------------------------------

const URI_NO_DEFAULT: Array<[string, Record<string, string>, number | string]> = [
  ['/v1', {}, 'Hello World V1!'],
  ['/v2', {}, 'Hello World V2!'],
  ['/v3', {}, 404],
  ['/', {}, 404],
  ['/v1/param/hello', {}, 'Parameter V1!'],
  ['/v2/param/hello', {}, 'Parameter V2!'],
  ['/v3/param/hello', {}, 404],
  ['/param/hello', {}, 404],
  ['/v1/multiple', {}, 'Multiple Versions 1 or 2'],
  ['/v2/multiple', {}, 'Multiple Versions 1 or 2'],
  ['/v3/multiple', {}, 404],
  ['/multiple', {}, 404],
  ['/neutral', {}, 'Neutral'],
  ['/v1/override', {}, 'Override Version 1'],
  ['/v2/override', {}, 'Override Version 2'],
  ['/v3/override', {}, 404],
  ['/override', {}, 404],
  ['/v1/override-partial', {}, 'Override Partial Version 1'],
  ['/v2/override-partial', {}, 'Override Partial Version 2'],
  ['/v3/override-partial', {}, 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', {}, 'Hello FooBar!'],
  ['/v1/foo/bar', {}, 404],
  ['/v2/foo/bar', {}, 404],
  ['/v3/foo/bar', {}, 404],
];

const URI_DEFAULT_V1: Array<[string, Record<string, string>, number | string]> = [
  ['/v1', {}, 'Hello World V1!'],
  ['/v2', {}, 'Hello World V2!'],
  ['/v3', {}, 404],
  ['/', {}, 404],
  ['/v1/param/hello', {}, 'Parameter V1!'],
  ['/v2/param/hello', {}, 'Parameter V2!'],
  ['/v3/param/hello', {}, 404],
  ['/param/hello', {}, 404],
  ['/v1/multiple', {}, 'Multiple Versions 1 or 2'],
  ['/v2/multiple', {}, 'Multiple Versions 1 or 2'],
  ['/v3/multiple', {}, 404],
  ['/multiple', {}, 404],
  ['/neutral', {}, 'Neutral'],
  ['/v1/override', {}, 'Override Version 1'],
  ['/v2/override', {}, 'Override Version 2'],
  ['/v3/override', {}, 404],
  ['/override', {}, 404],
  ['/v1/override-partial', {}, 'Override Partial Version 1'],
  ['/v2/override-partial', {}, 'Override Partial Version 2'],
  ['/v3/override-partial', {}, 404],
  ['/override-partial', {}, 404],
  ['/v1/foo/bar', {}, 'Hello FooBar!'],
  ['/v2/foo/bar', {}, 404],
  ['/v3/foo/bar', {}, 404],
  ['/foo/bar', {}, 404],
];

@Module({
  controllers: [
    MiddlewareController,
    MultipleMiddlewareVersionController,
    VersionNeutralMiddlewareController,
  ],
})
class MiddlewareExcludeFixtureModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(async (_req: Request, _next: () => Promise<Response>) => new Response(MIDDLEWARE_RESPONSE))
      .exclude('/middleware/neutral')
      .forRoutes(
        MiddlewareController,
        MultipleMiddlewareVersionController,
        VersionNeutralMiddlewareController
      );
  }
}

describe('Nest parity — URI versioning matrix', () => {
  test('without global default version', async () => {
    const { base } = await boot(NestFixtureModule, { type: VersioningType.URI });
    await expectMatrix(base, URI_NO_DEFAULT);
  });

  test('with global default version "1"', async () => {
    const { base } = await boot(NestFixtureModule, { type: VersioningType.URI, defaultVersion: '1' });
    await expectMatrix(base, URI_DEFAULT_V1);
  });

  test('middleware bound to controller classes applies on version-expanded paths', async () => {
    const { base } = await boot(MiddlewareFixtureModule, {
      type: VersioningType.URI,
      defaultVersion: '1',
    });

    const mwPaths = [
      ['/v1/middleware', 'Hello from middleware function!'],
      ['/v2/middleware/override', 'Hello from middleware function!'],
      ['/v1/middleware/multiple', 'Hello from middleware function!'],
      ['/v2/middleware/multiple', 'Hello from middleware function!'],
      ['/middleware/neutral', 'Hello from middleware function!'],
    ] as const;
    for (const [path, expected] of mwPaths) {
      const res = await get(base, path);
      expect({ path, status: res.status, body: res.body }).toEqual({ path, status: 200, body: expected });
    }

    // Unregistered /v2/middleware must 404 and NOT be intercepted by middleware;
    // unknown versions of middleware/multiple must not be intercepted either.
    for (const path of ['/v2/middleware', '/v3/middleware/multiple']) {
      const res = await get(base, path);
      expect({ path, status: res.status, body: res.body }).toEqual({
        path,
        status: 404,
        body: { statusCode: 404, message: 'Not Found' },
      });
    }
  });

  test('exclude() on a controller-targeted middleware matches version-stripped paths', async () => {
    const { base } = await boot(MiddlewareExcludeFixtureModule, {
      type: VersioningType.URI,
      defaultVersion: '1',
    });

    // Not excluded: middleware intercepts.
    for (const path of ['/v1/middleware', '/v2/middleware/override', '/v2/middleware/multiple']) {
      const res = await get(base, path);
      expect({ path, status: res.status, body: res.body }).toEqual({
        path,
        status: 200,
        body: MIDDLEWARE_RESPONSE,
      });
    }

    // Excluded base path: controller handles the request (no middleware response).
    const excluded = await get(base, '/middleware/neutral');
    expect(excluded.status).toBe(200);
    expect(excluded.body).toBe('Neutral');
  });
});

describe('Orbit runtime differences vs Nest (documented in tests)', () => {
  // Orbit has no implicit HEAD/OPTIONS derivation from GET/POST routes (Nest's
  // Express/Fastify adapters derive HEAD for GET automatically). Explicit
  // @Head/@Options and @All work under versioning.
  @Controller({ path: 'verbs', version: '1' })
  class VerbsController {
    @Get('get')
    get() { return { verb: 'get' }; }

    @Head('head')
    head() { return { verb: 'head' }; }

    @Options('opt')
    options() { return { verb: 'options' }; }

    @All('all')
    all() { return { verb: 'all' }; }
  }

  @Module({ controllers: [VerbsController] })
  class VerbsModule {}

  test('explicit @Head/@Options work; implicit HEAD/OPTIONS for @Get are not registered; @All answers all verbs', async () => {
    const { base } = await boot(VerbsModule, { type: VersioningType.URI, defaultVersion: '1' });

    const call = async (method: string, path: string) => {
      const res = await fetch(base + path, { method });
      return { status: res.status, text: await res.text() };
    };

    expect(await call('GET', '/v1/verbs/get')).toEqual({
      status: 200,
      text: JSON.stringify({ verb: 'get' }),
    });
    // Orbit does not auto-derive HEAD/OPTIONS for @Get handlers.
    expect((await call('HEAD', '/v1/verbs/get')).status).toBe(404);
    expect((await call('OPTIONS', '/v1/verbs/get')).status).toBe(404);

    // Explicit decorators are registered under the versioned path.
    const head = await call('HEAD', '/v1/verbs/head');
    expect(head.status).toBe(200);
    expect(head.text).toBe('');
    expect(await call('OPTIONS', '/v1/verbs/opt')).toEqual({
      status: 200,
      text: JSON.stringify({ verb: 'options' }),
    });

    // @All is reachable for every verb (except HEAD body is stripped by fetch).
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const res = await call(method, '/v1/verbs/all');
      expect({ method, status: res.status, text: res.text }).toEqual({
        method,
        status: 200,
        text: JSON.stringify({ verb: 'all' }),
      });
    }
    expect((await call('HEAD', '/v1/verbs/all')).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Header versioning (mirrors Nest header-versioning.spec.ts)
// ---------------------------------------------------------------------------

const h = (version: string) => ({ 'X-API-Version': version });

const HEADER_NO_DEFAULT: Array<[string, Record<string, string>, number | string]> = [
  ['/', h('1'), 'Hello World V1!'],
  ['/', h('2'), 'Hello World V2!'],
  ['/', h('3'), 404],
  ['/', h(''), 404],
  ['/', {}, 404],
  ['/param/hello', h('1'), 'Parameter V1!'],
  ['/param/hello', h('2'), 'Parameter V2!'],
  ['/param/hello', h('3'), 404],
  ['/param/hello', h(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', h('1'), 'Multiple Versions 1 or 2'],
  ['/multiple', h('2'), 'Multiple Versions 1 or 2'],
  ['/multiple', h('3'), 404],
  ['/multiple', h(''), 404],
  ['/multiple', {}, 404],
  ['/neutral', h('1'), 'Neutral'],
  ['/neutral', h('2'), 'Neutral'],
  ['/neutral', h(''), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', h('1'), 'Override Version 1'],
  ['/override', h('2'), 'Override Version 2'],
  ['/override', h('3'), 404],
  ['/override', h(''), 404],
  ['/override', {}, 404],
  ['/override-partial', h('1'), 'Override Partial Version 1'],
  ['/override-partial', h('2'), 'Override Partial Version 2'],
  ['/override-partial', h('3'), 404],
  ['/override-partial', h(''), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', h('1'), 'Hello FooBar!'],
  ['/foo/bar', h('2'), 'Hello FooBar!'],
  ['/foo/bar', h('3'), 'Hello FooBar!'],
  ['/foo/bar', h(''), 'Hello FooBar!'],
  ['/foo/bar', {}, 'Hello FooBar!'],
];

const HEADER_DEFAULT_V1: Array<[string, Record<string, string>, number | string]> = [
  ['/', h('1'), 'Hello World V1!'],
  ['/', h('2'), 'Hello World V2!'],
  ['/', h('3'), 404],
  ['/', h(''), 404],
  ['/', {}, 404],
  ['/param/hello', h('1'), 'Parameter V1!'],
  ['/param/hello', h('2'), 'Parameter V2!'],
  ['/param/hello', h('3'), 404],
  ['/param/hello', h(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', h('1'), 'Multiple Versions 1 or 2'],
  ['/multiple', h('2'), 'Multiple Versions 1 or 2'],
  ['/multiple', h('3'), 404],
  ['/multiple', h(''), 404],
  ['/multiple', {}, 404],
  ['/neutral', h('1'), 'Neutral'],
  ['/neutral', h('2'), 'Neutral'],
  ['/neutral', h(''), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', h('1'), 'Override Version 1'],
  ['/override', h('2'), 'Override Version 2'],
  ['/override', h('3'), 404],
  ['/override', h(''), 404],
  ['/override', {}, 404],
  ['/override-partial', h('1'), 'Override Partial Version 1'],
  ['/override-partial', h('2'), 'Override Partial Version 2'],
  ['/override-partial', h('3'), 404],
  ['/override-partial', h(''), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', h('1'), 'Hello FooBar!'],
  ['/foo/bar', h('2'), 404],
  ['/foo/bar', h('3'), 404],
  ['/foo/bar', h(''), 404],
  ['/foo/bar', {}, 404],
];

describe('Nest parity — HEADER versioning matrix', () => {
  test('without global default version', async () => {
    const { base } = await boot(NestFixtureModule, { type: VersioningType.HEADER });
    await expectMatrix(base, HEADER_NO_DEFAULT);
  });

  test('with global default version "1"', async () => {
    const { base } = await boot(NestFixtureModule, { type: VersioningType.HEADER, defaultVersion: '1' });
    await expectMatrix(base, HEADER_DEFAULT_V1);
  });
});

// ---------------------------------------------------------------------------
// Media-type versioning (mirrors Nest media-type-versioning.spec.ts)
// ---------------------------------------------------------------------------

const a = (accept: string) => ({ Accept: accept });

const MEDIA_NO_DEFAULT: Array<[string, Record<string, string>, number | string]> = [
  ['/', a('application/json;v=1'), 'Hello World V1!'],
  ['/', a('application/json;v=2'), 'Hello World V2!'],
  ['/', a('application/json;v=3'), 404],
  ['/', a('application/json'), 404],
  ['/', {}, 404],
  ['/param/hello', a('application/json;v=1'), 'Parameter V1!'],
  ['/param/hello', a('application/json;v=2'), 'Parameter V2!'],
  ['/param/hello', a('application/json;v=3'), 404],
  ['/param/hello', a(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', a('application/json;v=1'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/json;v=2'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/json;v=3'), 404],
  ['/multiple', a('application/json'), 404],
  ['/multiple', {}, 404],
  ['/neutral', a('application/json;v=1'), 'Neutral'],
  ['/neutral', a('application/json;v=2'), 'Neutral'],
  ['/neutral', a('application/json'), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', a('application/json;v=1'), 'Override Version 1'],
  ['/override', a('application/json;v=2'), 'Override Version 2'],
  ['/override', a('application/json;v=3'), 404],
  ['/override', a('application/json'), 404],
  ['/override', {}, 404],
  ['/override-partial', a('application/json;v=1'), 'Override Partial Version 1'],
  ['/override-partial', a('application/json;v=2'), 'Override Partial Version 2'],
  ['/override-partial', a('application/json;v=3'), 404],
  ['/override-partial', a('application/json'), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', a('application/json;v=1'), 'Hello FooBar!'],
  ['/foo/bar', a('application/json;v=2'), 'Hello FooBar!'],
  ['/foo/bar', a('application/json;v=3'), 'Hello FooBar!'],
  ['/foo/bar', a('application/json'), 'Hello FooBar!'],
  ['/foo/bar', {}, 'Hello FooBar!'],
];

const MEDIA_DEFAULT_V1: Array<[string, Record<string, string>, number | string]> = [
  ['/', a('application/json;v=1'), 'Hello World V1!'],
  ['/', a('application/json;v=2'), 'Hello World V2!'],
  ['/', a('application/json;v=3'), 404],
  ['/', a('application/json'), 404],
  ['/', {}, 404],
  ['/param/hello', a('application/json;v=1'), 'Parameter V1!'],
  ['/param/hello', a('application/json;v=2'), 'Parameter V2!'],
  ['/param/hello', a('application/json;v=3'), 404],
  ['/param/hello', a(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', a('application/json;v=1'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/json;v=2'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/json;v=3'), 404],
  ['/multiple', a('application/json'), 404],
  ['/multiple', {}, 404],
  ['/neutral', a('application/json;v=1'), 'Neutral'],
  ['/neutral', a('application/json;v=2'), 'Neutral'],
  ['/neutral', a('application/json'), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', a('application/json;v=1'), 'Override Version 1'],
  ['/override', a('application/json;v=2'), 'Override Version 2'],
  ['/override', a('application/json;v=3'), 404],
  ['/override', a('application/json'), 404],
  ['/override', {}, 404],
  ['/override-partial', a('application/json;v=1'), 'Override Partial Version 1'],
  ['/override-partial', a('application/json;v=2'), 'Override Partial Version 2'],
  ['/override-partial', a('application/json;v=3'), 404],
  ['/override-partial', a('application/json'), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', a('application/json;v=1'), 'Hello FooBar!'],
  ['/foo/bar', a('application/json;v=2'), 404],
  ['/foo/bar', a('application/json;v=3'), 404],
  ['/foo/bar', a('application/json'), 404],
  ['/foo/bar', {}, 404],
];

describe('Nest parity — MEDIA_TYPE versioning matrix (key "v=")', () => {
  test('without global default version', async () => {
    const { base } = await boot(NestFixtureModule, {
      type: VersioningType.MEDIA_TYPE,
      key: 'v=',
    });
    await expectMatrix(base, MEDIA_NO_DEFAULT);
  });

  test('with global default version "1"', async () => {
    const { base } = await boot(NestFixtureModule, {
      type: VersioningType.MEDIA_TYPE,
      key: 'v=',
      defaultVersion: '1',
    });
    await expectMatrix(base, MEDIA_DEFAULT_V1);
  });
});

// ---------------------------------------------------------------------------
// Custom versioning (mirrors Nest custom-versioning.spec.ts extractor)
// ---------------------------------------------------------------------------

/**
 * Nest's extractor adapted to the Fetch Request (Orbit handlers/extractors
 * receive a web Request instead of Express's request object).
 */
const nestCustomExtractor = (request: Request): string | string[] | undefined => {
  const versions = request.headers
    .get('Accept')
    ?.split(',')
    .map(header => header.match(/v(\d+\.?\d*)\+json$/))
    .filter(match => match && match.length)
    .map(matchArray => matchArray![1])
    .sort()
    .reverse();
  return versions as string[] | undefined;
};

const CUSTOM_NO_DEFAULT: Array<[string, Record<string, string>, number | string]> = [
  ['/', a('application/foo.v1+json'), 'Hello World V1!'],
  ['/', a('application/foo.v2+json'), 'Hello World V2!'],
  ['/', a('application/foo.v3+json'), 404],
  ['/', a('application/json'), 404],
  ['/', {}, 404],
  ['/param/hello', a('application/foo.v1+json'), 'Parameter V1!'],
  ['/param/hello', a('application/foo.v2+json'), 'Parameter V2!'],
  ['/param/hello', a('application/foo.v3+json'), 404],
  ['/param/hello', a(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', a('application/foo.v1+json'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/foo.v2+json'), 'Multiple Versions 1 or 2'],
  // Extractor returns ['3','2']; handler supports ['1','2'] -> intersection picks 2.
  ['/multiple', a('application/foo.v2+json, application/foo.v3+json'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/foo.v3+json'), 404],
  ['/multiple', a('application/json'), 404],
  ['/multiple', {}, 404],
  ['/neutral', a('application/foo.v1+json'), 'Neutral'],
  ['/neutral', a('application/foo.v2+json'), 'Neutral'],
  ['/neutral', a('application/json'), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', a('application/foo.v1+json'), 'Override Version 1'],
  ['/override', a('application/foo.v2+json'), 'Override Version 2'],
  ['/override', a('application/foo.v3+json'), 404],
  ['/override', a('application/json'), 404],
  ['/override', {}, 404],
  ['/override-partial', a('application/foo.v1+json'), 'Override Partial Version 1'],
  ['/override-partial', a('application/foo.v2+json'), 'Override Partial Version 2'],
  ['/override-partial', a('application/foo.v3+json'), 404],
  ['/override-partial', a('application/json'), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', a('application/foo.v1+json'), 'Hello FooBar!'],
  ['/foo/bar', a('application/foo.v2+json'), 'Hello FooBar!'],
  ['/foo/bar', a('application/foo.v3+json'), 'Hello FooBar!'],
  ['/foo/bar', a('application/json'), 'Hello FooBar!'],
  ['/foo/bar', {}, 'Hello FooBar!'],
];

const CUSTOM_DEFAULT_V1: Array<[string, Record<string, string>, number | string]> = [
  ['/', a('application/foo.v1+json'), 'Hello World V1!'],
  ['/', a('application/foo.v2+json'), 'Hello World V2!'],
  ['/', a('application/foo.v3+json'), 404],
  ['/', a('application/json'), 404],
  ['/', {}, 404],
  ['/param/hello', a('application/foo.v1+json'), 'Parameter V1!'],
  ['/param/hello', a('application/foo.v2+json'), 'Parameter V2!'],
  ['/param/hello', a('application/foo.v3+json'), 404],
  ['/param/hello', a(''), 404],
  ['/param/hello', {}, 404],
  ['/multiple', a('application/foo.v1+json'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/foo.v2+json'), 'Multiple Versions 1 or 2'],
  ['/multiple', a('application/foo.v3+json'), 404],
  ['/multiple', a('application/json'), 404],
  ['/multiple', {}, 404],
  ['/neutral', a('application/foo.v1+json'), 'Neutral'],
  ['/neutral', a('application/foo.v2+json'), 'Neutral'],
  ['/neutral', a('application/json'), 'Neutral'],
  ['/neutral', {}, 'Neutral'],
  ['/override', a('application/foo.v1+json'), 'Override Version 1'],
  ['/override', a('application/foo.v2+json'), 'Override Version 2'],
  ['/override', a('application/foo.v3+json'), 404],
  ['/override', a('application/json'), 404],
  ['/override', {}, 404],
  ['/override-partial', a('application/foo.v1+json'), 'Override Partial Version 1'],
  ['/override-partial', a('application/foo.v2+json'), 'Override Partial Version 2'],
  ['/override-partial', a('application/foo.v3+json'), 404],
  ['/override-partial', a('application/json'), 404],
  ['/override-partial', {}, 404],
  ['/foo/bar', a('application/foo.v1+json'), 'Hello FooBar!'],
  ['/foo/bar', a('application/foo.v2+json'), 404],
  ['/foo/bar', a('application/foo.v3+json'), 404],
  ['/foo/bar', a('application/json'), 404],
  ['/foo/bar', {}, 404],
];

describe('Nest parity — CUSTOM versioning matrix (Nest extractor)', () => {
  test('without global default version', async () => {
    const { base } = await boot(NestFixtureModule, {
      type: VersioningType.CUSTOM,
      extractor: nestCustomExtractor,
    });
    await expectMatrix(base, CUSTOM_NO_DEFAULT);
  });

  test('with global default version "1"', async () => {
    const { base } = await boot(NestFixtureModule, {
      type: VersioningType.CUSTOM,
      extractor: nestCustomExtractor,
      defaultVersion: '1',
    });
    await expectMatrix(base, CUSTOM_DEFAULT_V1);
  });
});
