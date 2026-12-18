import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  VersioningManager,
  VersioningType,
  Version,
  VERSION_METADATA,
  VERSION_NEUTRAL,
  normalizeRequestVersion,
  resolveEffectiveVersion,
  expandVersionedRoutePaths,
  type VersioningOptions,
} from './versioning';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { RouteExplorer } from '../router/route-explorer';
import { Container } from '../container/container';
import { OrbitFactory } from '../application/orbit-factory';
import { Module } from '../decorators/module.decorator';

const req = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { headers });

describe('VersioningManager', () => {
  test('extracts version from URI path', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri' });
    expect(vm.extractVersion(req('/v1/users'))).toBe('1');
    expect(vm.extractVersion(req('/v2.1/users'))).toBe('2.1');
  });

  test('returns null when no version segment in URI', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri' });
    expect(vm.extractVersion(req('/users'))).toBeNull();
  });

  test('prefix: false matches bare numeric segments', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri', prefix: false });
    expect(vm.extractVersion(req('/1/users'))).toBe('1');
    expect(vm.extractVersion(req('/users'))).toBeNull();
  });

  test('custom prefix', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri', prefix: 'api-v' });
    expect(vm.extractVersion(req('/api-v3/users'))).toBe('3');
  });

  test('header-based versioning', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'header' });
    expect(vm.extractVersion(req('/users', { 'X-API-Version': '2' }))).toBe('2');
    expect(vm.extractVersion(req('/users'))).toBeNull();
  });

  test('media-type versioning', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'media' });
    expect(vm.extractVersion(req('/users', { Accept: 'application/json; version=2' }))).toBe('2');
  });

  test('extractVersion returns null when not configured', () => {
    expect(new VersioningManager().extractVersion(req('/v1/users'))).toBeNull();
  });

  test('matchVersion: neutral and undefined handlers always match', () => {
    const vm = new VersioningManager();
    expect(vm.matchVersion('1', undefined)).toBe(true);
  });

  test('matchVersion: request falls back to defaultVersion', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri', defaultVersion: '1' });
    expect(vm.matchVersion(null, '1')).toBe(true);
  });

  test('matchVersion: strict equality on arrays', () => {
    const vm = new VersioningManager();
    expect(vm.matchVersion(['1', '2'], ['2', '3'])).toBe(true);
    expect(vm.matchVersion('1', '2')).toBe(false);
  });

  test('buildVersionedPath only applies to uri type', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'header' });
    expect(vm.buildVersionedPath('/users', '1')).toBe('/users');

    vm.configure({ type: 'uri' });
    expect(vm.buildVersionedPath('/users', '1')).toBe('/v1/users');
    expect(vm.buildVersionedPath('users', '1')).toBe('/v1/users');
  });
});

describe('@Version decorator', () => {
  test('stores version metadata on handler', () => {
    class C {
      @Version('2')
      handler() {}
    }
    expect(Reflect.getMetadata(VERSION_METADATA, C.prototype.handler)).toBe('2');
  });

  test('stores version metadata on class and accepts neutral/array values', () => {
    @Version('1')
    class Single {}
    @Version(['1', '2'])
    class Multi {}
    @Version(VERSION_NEUTRAL)
    class Neutral {}

    expect(Reflect.getMetadata(VERSION_METADATA, Single)).toBe('1');
    expect(Reflect.getMetadata(VERSION_METADATA, Multi)).toEqual(['1', '2']);
    expect(Reflect.getMetadata(VERSION_METADATA, Neutral)).toBe(VERSION_NEUTRAL);
  });
});

describe('VersioningType', () => {
  test('exposes string constants for every strategy', () => {
    expect(VersioningType.URI).toBe('uri');
    expect(VersioningType.HEADER).toBe('header');
    expect(VersioningType.MEDIA_TYPE).toBe('media');
    expect(VersioningType.CUSTOM).toBe('custom');
  });
});

describe('normalizeRequestVersion', () => {
  test('treats undefined/null/empty values as "no version"', () => {
    expect(normalizeRequestVersion(undefined)).toBeNull();
    expect(normalizeRequestVersion(null)).toBeNull();
    expect(normalizeRequestVersion('')).toBeNull();
    expect(normalizeRequestVersion([])).toBeNull();
    expect(normalizeRequestVersion(['', ''])).toBeNull();
  });

  test('keeps strings and non-empty string arrays (filters blanks)', () => {
    expect(normalizeRequestVersion('1')).toBe('1');
    expect(normalizeRequestVersion(['1', '2'])).toEqual(['1', '2']);
    expect(normalizeRequestVersion(['1', '', '2'])).toEqual(['1', '2']);
  });
});

describe('resolveEffectiveVersion', () => {
  const opts: VersioningOptions = { type: 'uri', defaultVersion: '1' };

  test('returns undefined when versioning is disabled', () => {
    expect(resolveEffectiveVersion('2', null)).toBeUndefined();
    expect(resolveEffectiveVersion(undefined, null)).toBeUndefined();
  });

  test('explicit metadata beats the default version', () => {
    expect(resolveEffectiveVersion('2', opts)).toBe('2');
    expect(resolveEffectiveVersion(['1', '2'], opts)).toEqual(['1', '2']);
  });

  test('falls back to defaultVersion when there is no explicit version', () => {
    expect(resolveEffectiveVersion(undefined, opts)).toBe('1');
  });

  test('VERSION_NEUTRAL is explicit and never replaced by defaultVersion', () => {
    expect(resolveEffectiveVersion(VERSION_NEUTRAL, opts)).toBe(VERSION_NEUTRAL);
  });
});

describe('expandVersionedRoutePaths', () => {
  const uri = (extra: Partial<VersioningOptions> = {}): VersioningOptions => ({ type: 'uri', ...extra });

  test('inserts the version segment before the path', () => {
    expect(expandVersionedRoutePaths('/users', '1', uri())).toEqual(['/v1/users']);
    expect(expandVersionedRoutePaths('/users', '2.1', uri())).toEqual(['/v2.1/users']);
  });

  test('root path yields bare version path', () => {
    expect(expandVersionedRoutePaths('/', '1', uri())).toEqual(['/v1']);
    expect(expandVersionedRoutePaths('', '1', uri())).toEqual(['/v1']);
  });

  test('array versions produce one path per version, preserving order and deduping', () => {
    expect(expandVersionedRoutePaths('/multiple', ['1', '2'], uri())).toEqual(['/v1/multiple', '/v2/multiple']);
    expect(expandVersionedRoutePaths('/multiple', ['1', '1', '2'], uri())).toEqual(['/v1/multiple', '/v2/multiple']);
  });

  test('VERSION_NEUTRAL, undefined and empty-string versions keep the base path', () => {
    expect(expandVersionedRoutePaths('/neutral', VERSION_NEUTRAL, uri())).toEqual(['/neutral']);
    expect(expandVersionedRoutePaths('/plain', undefined, uri())).toEqual(['/plain']);
    expect(expandVersionedRoutePaths('/blank', '', uri())).toEqual(['/blank']);
  });

  test('mixed arrays keep neutral routes unversioned and dedupe them', () => {
    expect(expandVersionedRoutePaths('/mixed', ['1', VERSION_NEUTRAL, '2'], uri()))
      .toEqual(['/v1/mixed', '/mixed', '/v2/mixed']);
    expect(expandVersionedRoutePaths('/mixed', [VERSION_NEUTRAL, VERSION_NEUTRAL], uri()))
      .toEqual(['/mixed']);
  });

  test('prefix: false drops the prefix; custom and empty prefixes are respected', () => {
    expect(expandVersionedRoutePaths('/users', '1', uri({ prefix: false }))).toEqual(['/1/users']);
    expect(expandVersionedRoutePaths('/', '1', uri({ prefix: false }))).toEqual(['/1']);
    expect(expandVersionedRoutePaths('/users', '1', uri({ prefix: 'api-v' }))).toEqual(['/api-v1/users']);
    expect(expandVersionedRoutePaths('/users', '1', uri({ prefix: '' }))).toEqual(['/1/users']);
  });

  test('non-URI versioning (and disabled versioning) return the base path unchanged', () => {
    expect(expandVersionedRoutePaths('/users', '1', { type: 'header' })).toEqual(['/users']);
    expect(expandVersionedRoutePaths('/users', '1', { type: 'media' })).toEqual(['/users']);
    expect(expandVersionedRoutePaths('/users', '1', { type: 'custom' })).toEqual(['/users']);
    expect(expandVersionedRoutePaths('/users', '1', null)).toEqual(['/users']);
  });
});

describe('VersioningManager — configuration and extraction edges', () => {
  test('configure applies defaults and dedupes defaultVersion arrays', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri', defaultVersion: ['1', '2', '1'] });
    expect(vm.getOptions()).toEqual({
      type: 'uri',
      defaultVersion: ['1', '2'],
      prefix: 'v',
      header: 'X-API-Version',
      key: 'version',
    });

    vm.configure({});
    expect(vm.getOptions()).toMatchObject({ type: 'uri', prefix: 'v', header: 'X-API-Version', key: 'version' });
  });

  test('empty prefix registers bare version segments in URI extraction', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri', prefix: '' });
    expect(vm.extractVersion(req('/1/users'))).toBe('1');
    expect(vm.stripLeadingVersionFromPath('/1/users')).toEqual({ path: '/users', version: '1' });
  });

  test('header lookup is case-insensitive and an empty header counts as no version', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'header' });
    expect(vm.extractVersion(req('/', { 'X-API-Version': '2' }))).toBe('2');
    expect(vm.extractVersion(req('/', { 'x-api-version': '2' }))).toBe('2');
    expect(vm.extractVersion(req('/', { 'X-API-Version': '' }))).toBeNull();
    expect(vm.extractRequestVersion(req('/', { 'X-API-Version': '' }))).toBeNull();
    expect(vm.extractRequestVersion(req('/'))).toBeNull();
  });

  test('media type key ending in "=" (Nest-style) extracts the version parameter', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'media', key: 'v=' });
    expect(vm.extractVersion(req('/', { Accept: 'application/json;v=1' }))).toBe('1');
    expect(vm.extractVersion(req('/', { Accept: 'application/json; v=2.5' }))).toBe('2.5');
    // Accept without a version parameter and empty Accept supply no version.
    expect(vm.extractVersion(req('/', { Accept: 'application/json' }))).toBeNull();
    expect(vm.extractVersion(req('/', { Accept: '' }))).toBeNull();
    expect(vm.extractVersion(req('/'))).toBeNull();
  });

  test('media type key "v" still matches both parameter forms', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'media', key: 'v' });
    expect(vm.extractVersion(req('/', { Accept: 'application/json; v=3' }))).toBe('3');
    expect(vm.extractVersion(req('/', { Accept: 'application/json;v4' }))).toBe('4');
  });

  test('media type with empty key supplies no version', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'media', key: '=' });
    expect(vm.extractVersion(req('/', { Accept: 'application/json;v=1' }))).toBeNull();
  });

  test('custom extractor returning array/empty is normalized', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'custom', extractor: () => ['2', '1', ''] });
    expect(vm.extractVersion(req('/'))).toEqual(['2', '1']);

    vm.configure({ type: 'custom', extractor: () => [] });
    expect(vm.extractRequestVersion(req('/'))).toBeNull();

    vm.configure({ type: 'custom', extractor: () => undefined });
    expect(vm.extractRequestVersion(req('/'))).toBeNull();
  });

  test('unsupported type without extractor supplies no version', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'custom' });
    expect(vm.extractVersion(req('/v1/users'))).toBeNull();
  });
});

describe('VersioningManager.matchesRequestVersion — adapter semantics', () => {
  const vm = new VersioningManager();
  vm.configure({ type: 'header', defaultVersion: '1' });

  test('unversioned and single-neutral handlers match any request version', () => {
    expect(vm.matchesRequestVersion('3', undefined)).toBe(true);
    expect(vm.matchesRequestVersion(null, undefined)).toBe(true);
    expect(vm.matchesRequestVersion('3', VERSION_NEUTRAL)).toBe(true);
    expect(vm.matchesRequestVersion(null, VERSION_NEUTRAL)).toBe(true);
  });

  test('an array containing only VERSION_NEUTRAL matches missing versions but not supplied ones (Nest filter)', () => {
    // Nest only special-cases a scalar VERSION_NEUTRAL before the array branch;
    // for arrays it falls through to version.includes(headerVersion) -> false.
    expect(vm.matchesRequestVersion(null, [VERSION_NEUTRAL])).toBe(true);
    expect(vm.matchesRequestVersion('3', [VERSION_NEUTRAL])).toBe(false);
  });

  test('single and array versions require an intersecting supplied version', () => {
    expect(vm.matchesRequestVersion('1', '1')).toBe(true);
    expect(vm.matchesRequestVersion('3', '1')).toBe(false);
    expect(vm.matchesRequestVersion(['2', '3'], ['1', '2'])).toBe(true);
    expect(vm.matchesRequestVersion(['3'], ['1', '2'])).toBe(false);
    expect(vm.matchesRequestVersion(['1', '2'], '1')).toBe(true);
    expect(vm.matchesRequestVersion('2', ['1', '2'])).toBe(true);
  });

  test('a missing request version only passes neutral handlers — never defaultVersion', () => {
    expect(vm.matchesRequestVersion(null, '1')).toBe(false);
    expect(vm.matchesRequestVersion(null, ['1', '2'])).toBe(false);
    expect(vm.matchesRequestVersion(null, ['1', VERSION_NEUTRAL])).toBe(true);
    expect(vm.matchesRequestVersion('', ['1', VERSION_NEUTRAL])).toBe(true);
  });

  test('a neutral entry in a mixed array does not match arbitrary supplied versions', () => {
    expect(vm.matchesRequestVersion('3', ['1', VERSION_NEUTRAL])).toBe(false);
    expect(vm.matchesRequestVersion('1', ['1', VERSION_NEUTRAL])).toBe(true);
  });

  test('empty-string version is constraint-free but an empty array matches nothing', () => {
    expect(vm.matchesRequestVersion('3', '')).toBe(true);
    expect(vm.matchesRequestVersion(null, '')).toBe(true);
    expect(vm.matchesRequestVersion('1', [])).toBe(false);
    expect(vm.matchesRequestVersion(null, [])).toBe(false);
  });

  test('normalizes array request versions and ignores blanks', () => {
    expect(vm.matchesRequestVersion(['1'], '1')).toBe(true);
    expect(vm.matchesRequestVersion([], '1')).toBe(false);
  });
});

describe('VersioningManager.stripLeadingVersionFromPath', () => {
  const vm = new VersioningManager();
  vm.configure({ type: 'uri', prefix: 'v' });

  test('strips only a leading version segment', () => {
    expect(vm.stripLeadingVersionFromPath('/v1')).toEqual({ path: '/', version: '1' });
    expect(vm.stripLeadingVersionFromPath('/v2/middleware')).toEqual({ path: '/middleware', version: '2' });
    expect(vm.stripLeadingVersionFromPath('/v1/foo/bar')).toEqual({ path: '/foo/bar', version: '1' });
  });

  test('leaves paths without a leading version untouched', () => {
    expect(vm.stripLeadingVersionFromPath('/foo/bar')).toEqual({ path: '/foo/bar', version: null });
    expect(vm.stripLeadingVersionFromPath('/foo/v2/bar')).toEqual({ path: '/foo/v2/bar', version: null });
    expect(vm.stripLeadingVersionFromPath('/')).toEqual({ path: '/', version: null });
  });

  test('non-URI versioning never strips', () => {
    vm.configure({ type: 'header' });
    expect(vm.stripLeadingVersionFromPath('/v1/users')).toEqual({ path: '/v1/users', version: null });
  });
});

describe('RouteExplorer version metadata resolution', () => {
  test('method @Version overrides controller version; class @Version and Controller({version}) both apply', async () => {
    @Controller()
    class MethodOverrideController {
      @Version('2')
      @Get('/override')
      override() { return 'v2'; }
    }

    @Controller({ path: 'partial', version: '1' })
    class PartialController {
      @Get('/handler')
      inherited() { return 'v1'; }

      @Version('2')
      @Get('/handler')
      overridden() { return 'v2'; }
    }

    @Version('3')
    @Controller('class-versioned')
    class ClassVersionController {
      @Get('/x')
      x() { return 'v3'; }
    }

    @Controller({ path: 'plain' })
    class PlainController {
      @Get('/x')
      x() { return 'none'; }
    }

    const container = new Container();
    const explorer = new RouteExplorer(container);
    const routes = await explorer.explore([
      MethodOverrideController,
      PartialController,
      ClassVersionController,
      PlainController,
    ]);

    const byKey = (controller: Function, methodName: string) => {
      const route = routes.find(r => r.controller === controller && r.methodName === methodName);
      expect(route).toBeDefined();
      return route!;
    };

    expect(byKey(MethodOverrideController, 'override').version).toBe('2');
    expect(byKey(PartialController, 'inherited').version).toBe('1');
    expect(byKey(PartialController, 'overridden').version).toBe('2');
    expect(byKey(ClassVersionController, 'x').version).toBe('3');
    expect(byKey(PlainController, 'x').version).toBeUndefined();
  });

  test('@Version on prototype+method metadata (Reflect.defineMetadata form) is honoured', async () => {
    @Controller({ version: '1' })
    class ProtoMetaController {
      @Get('/x')
      x() { return 'x'; }
    }
    Reflect.defineMetadata(VERSION_METADATA, '4', ProtoMetaController.prototype, 'x');

    const explorer = new RouteExplorer(new Container());
    const routes = await explorer.explore([ProtoMetaController]);
    expect(routes[0].version).toBe('4');
  });

  test('Controller({ version: VERSION_NEUTRAL }) is propagated', async () => {
    @Controller({ path: 'neutral', version: VERSION_NEUTRAL })
    class NeutralController {
      @Get('/n')
      n() { return 'n'; }
    }
    const explorer = new RouteExplorer(new Container());
    const routes = await explorer.explore([NeutralController]);
    expect(routes[0].version).toBe(VERSION_NEUTRAL);
  });
});

describe('OrbitApplication.enableVersioning — configuration surface', () => {
  test('returns this, exposes manager/options, and defaults to URI versioning', async () => {
    @Controller({ path: 'ping', version: '1' })
    class PingController {
      @Get('/')
      ping() { return 'pong'; }
    }
    @Module({ controllers: [PingController] })
    class PingModule {}

    const app = await OrbitFactory.create(PingModule, { logger: false });
    expect(app.getVersioningManager()).toBeNull();
    expect(app.getVersioningOptions()).toBeNull();

    const returned = app.enableVersioning();
    expect(returned).toBe(app);
    expect(app.getVersioningManager()).toBeInstanceOf(VersioningManager);
    expect(app.getVersioningOptions()).toMatchObject({
      type: 'uri',
      prefix: 'v',
      header: 'X-API-Version',
      key: 'version',
    });

    // Routes keep their base path + explicit metadata; expansion happens in the index.
    const routes = app.getRoutes();
    expect(routes).toHaveLength(1);
    expect(routes[0].path).toBe('/ping');
    expect(routes[0].version).toBe('1');

    // Re-configuring replaces the manager and options.
    app.enableVersioning({ type: VersioningType.HEADER, header: 'X-V', defaultVersion: '2' });
    expect(app.getVersioningOptions()).toMatchObject({
      type: 'header',
      header: 'X-V',
      defaultVersion: '2',
    });
  });
});
