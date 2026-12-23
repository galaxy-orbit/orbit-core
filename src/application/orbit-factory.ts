import 'reflect-metadata';
import {
  applySecureHeaderRecord,
  buildSecureHeaders,
  IntrinsicException,
  RequestMethod,
  type SecureHeaderOptions,
} from '@galaxy-stack/orbit-common';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import type { DynamicModule } from '../interfaces/module.interface';
import { Container } from '../container/container';
import { ModuleScanner, ModuleCompiler } from '../module/module-scanner';
import { RouteExplorer, RequestHandler, type RouteDefinition } from '../router/route-explorer';
import {
  compileHostPatterns,
  getRequestHostInfo,
  matchHostPatterns,
  setMatchedHostParams,
  type CompiledHostPatterns,
} from '../router/host-matcher';
import { Reflector } from '../metadata/reflection';
import {
  VersioningManager,
  VersioningType,
  expandVersionedRoutePaths,
  resolveEffectiveVersion,
  type RequestVersion,
  type ResolvedVersioningOptions,
  type VersioningOptions,
  type VersionValue,
} from '../versioning/versioning';
import {
  createGlobalEnhancerRegistry,
  type GlobalEnhancerRegistry,
  type GlobalEnhancerTokens,
} from '../pipeline/execution-pipeline';
import type { 
  Middleware, 
  MiddlewareFunction, 
  GalaxyMiddleware, 
  CorsOptions, 
  StaticServeOptions 
} from '../middleware/middleware.interface';
import type { MiddlewareConfiguration, RouteInfo } from '../middleware/middleware-consumer';
import { CorsMiddleware } from '../middleware/cors.middleware';
import { StaticMiddleware } from '../middleware/static.middleware';
import {
  hasOnModuleInit,
  hasOnModuleDestroy,
  hasOnApplicationBootstrap,
  hasOnApplicationShutdown,
  hasBeforeApplicationShutdown,
} from '../lifecycle/lifecycle.interface';

export interface OrbitApplicationOptions {
  port?: number;
  hostname?: string;
  logger?: boolean | Console;
  cors?: boolean | CorsOptions;
  /**
   * Secure response headers (helmet-style) applied to every response by
   * default. Set `false` to disable, or pass an object to customize
   * individual headers. CSRF / rate limiting / sanitization stay opt-in via
   * SecurityModule and ThrottlerModule.
   */
  security?: boolean | SecureHeaderOptions;
  /**
   * Minimal view engine used by handlers decorated with `@Render(template)`.
   * Receives the template name, the value returned by the handler and the
   * request. Return a string (sent as `text/html`) or a `Response`.
   * When omitted, `@Render()` routes answer 501.
   */
  render?: RenderHook;
  /**
   * Fail fast at bootstrap when a module depends on a provider that is neither
   * declared locally, exported by its imports, nor provided by a global module.
   * Default: false (flat container).
   */
  strictModuleBoundaries?: boolean;
}

export type RenderHook = (
  template: string,
  data: any,
  request: Request
) => string | Response | Promise<string | Response>;

/** One entry of `setGlobalPrefix(prefix, { exclude })`. */
export interface GlobalPrefixExcludeRoute {
  path: string;
  /** Method(s) to exclude; omitted or `RequestMethod.ALL` excludes every method. */
  method?: RequestMethod | string | (RequestMethod | string)[];
}

export interface GlobalPrefixOptions {
  exclude?: (string | GlobalPrefixExcludeRoute)[];
}

/**
 * Normalize a global prefix: leading slash added, trailing slash stripped,
 * empty/`'/'` becomes `''`. `'api'`, `'/api'` and `'api/'` all become `/api`.
 */
export function normalizeGlobalPrefix(prefix: string | undefined | null): string {
  if (!prefix) return '';
  const cleaned = String(prefix).trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  return cleaned ? `/${cleaned}` : '';
}

/** Nest numeric RequestMethod order, for callers passing Nest-style numbers. */
const NEST_REQUEST_METHOD_NAMES = [
  'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD', 'SEARCH',
  'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK', 'QUERY',
];

/** Normalize a method value from `exclude` to an uppercase method name. */
function normalizeRequestMethod(raw: unknown): string {
  if (typeof raw === 'number') {
    return NEST_REQUEST_METHOD_NAMES[raw] ?? String(raw);
  }
  return String(raw).toUpperCase();
}

/** Normalize a route/exclusion path for exact comparison (leading slash, no trailing slash). */
function normalizeMatchPath(path: string | undefined | null): string {
  const raw = String(path ?? '').trim();
  if (!raw || raw === '/') return '/';
  const cleaned = raw.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  return `/${cleaned}`;
}

/** A route plus the concrete path/version it is registered under. */
interface IndexedRoute {
  route: RouteDefinition;
  /** Effective version (explicit metadata or app default); undefined = unversioned. */
  version: VersionValue | undefined;
  /** Concrete path: expanded with the version segment for URI versioning. */
  path: string;
  /** Compiled host constraint for this route, or null when it matches any host. */
  hostMatchers: CompiledHostPatterns | null;
}

interface CompiledRoute extends IndexedRoute {
  segments: string[];
  hasWildcard: boolean;
}

export class OrbitApplication {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private routes: RouteDefinition[] = [];
  /**
   * Static (no :params, no *) routes indexed as pathname → method → ordered
   * candidates. Multiple candidates occur when several versioned handlers share
   * the same method/path; the first candidate whose version matches wins.
   */
  private staticRouteIndex = new Map<string, Map<string, IndexedRoute[]>>();
  /** All routes (base and version-expanded) with pre-split segments for fallback matching. */
  private compiledRoutes: CompiledRoute[] = [];
  /** Global prefix from setGlobalPrefix(), normalized ('/api') or '' when unset. */
  private globalPrefix = '';
  private globalPrefixOptions: GlobalPrefixOptions = {};
  /** Unprefixed controller/method path per route (used to re-apply prefixes). */
  private routeBasePaths = new WeakMap<RouteDefinition, string>();
  /** True when at least one registered route has a host constraint (hot-path gate). */
  private hasHostRestrictedRoutes = false;
  /** App-owned API versioning state; null until enableVersioning() is called. */
  private versioningManager: VersioningManager | null = null;
  private versioningOptions: ResolvedVersioningOptions | null = null;
  private logger: Console | null = null;
  private middlewares: MiddlewareFunction[] = [];
  private moduleMiddlewareConfigs: Map<Type, MiddlewareConfiguration[]> = new Map();
  private isShuttingDown = false;
  private shutdownCallbacks: ((signal?: string) => Promise<void> | void)[] = [];
  public port: number = 0;
  /** Global enhancer registry shared with every RequestHandler this app creates. */
  private readonly globalEnhancers: GlobalEnhancerRegistry;

  constructor(
    private container: Container,
    private options: OrbitApplicationOptions = {},
    globalEnhancers?: GlobalEnhancerRegistry
  ) {
    this.globalEnhancers = globalEnhancers ?? createGlobalEnhancerRegistry();
    this.logger = options.logger === false ? null : (options.logger === true ? console : (options.logger || console));
    
    if (options.cors) {
      const corsOptions = options.cors === true ? {} : options.cors;
      this.use(new CorsMiddleware(corsOptions));
    }

    this.secureHeaderOptions =
      options.security === false
        ? null
        : typeof options.security === 'object'
          ? options.security
          : {};
    this.secureHeadersRecord = this.secureHeaderOptions === null
      ? null
      : buildSecureHeaders(this.secureHeaderOptions);
  }

  private readonly secureHeaderOptions: SecureHeaderOptions | null;
  private readonly secureHeadersRecord: Record<string, string> | null;

  setRoutes(routes: RouteDefinition[]): void {
    this.routes = routes;
    for (const route of routes) {
      if (!this.routeBasePaths.has(route)) {
        this.routeBasePaths.set(route, route.path);
      }
    }
    this.applyGlobalPrefixToRoutes();
    this.buildRouteIndex(routes);
  }

  /**
   * Prefix every route with a global path prefix (NestJS-compatible).
   *
   * Composition order: global prefix → URI version prefix → controller path →
   * method path. The prefix is normalized (leading `/` added, trailing `/`
   * stripped); `'api'`, `'/api'` and `'api/'` are equivalent. Chainable.
   *
   * `options.exclude` keeps selected routes at their unprefixed paths; entries
   * are path strings (all methods) or `{ path, method }` objects where
   * `method` is a `RequestMethod` / method string (or an array). Exclusion
   * paths are matched against the declared controller/method path, without the
   * global prefix and without the URI version prefix.
   *
   * Calling this rebuilds the route index; call it before `listen()`.
   */
  setGlobalPrefix(prefix: string, options: GlobalPrefixOptions = {}): this {
    this.globalPrefix = normalizeGlobalPrefix(prefix);
    this.globalPrefixOptions = { ...(options || {}) };
    this.applyGlobalPrefixToRoutes();
    this.buildRouteIndex(this.routes);
    return this;
  }

  /** Configured global prefix ('/api'), or '' when unset. */
  getGlobalPrefix(): string {
    return this.globalPrefix;
  }

  /** Options passed to setGlobalPrefix() ({ exclude? }), or {} when unset. */
  getGlobalPrefixOptions(): GlobalPrefixOptions {
    return this.globalPrefixOptions;
  }

  /** Update route.path to include the global prefix unless the route is excluded. */
  private applyGlobalPrefixToRoutes(): void {
    for (const route of this.routes) {
      const basePath = this.routeBasePaths.get(route) ?? route.path;
      this.routeBasePaths.set(route, basePath);
      route.path = this.isExcludedFromGlobalPrefix(basePath, route.method)
        ? basePath
        : this.prependGlobalPrefix(basePath);
    }
  }

  private prependGlobalPrefix(basePath: string): string {
    if (!this.globalPrefix) return basePath;
    if (basePath === '/' || basePath === '') return this.globalPrefix;
    return this.globalPrefix + basePath;
  }

  /** Whether a declared (unprefixed, unversioned) route is excluded from the prefix. */
  private isExcludedFromGlobalPrefix(basePath: string, method: string): boolean {
    const exclude = this.globalPrefixOptions.exclude;
    if (!exclude || exclude.length === 0) return false;
    for (const entry of exclude) {
      if (entry === null || entry === undefined) continue;
      const entryPath = typeof entry === 'string' ? entry : entry.path;
      if (typeof entryPath !== 'string') continue;
      if (typeof entry !== 'string' && !this.methodMatchesExclusion(entry.method, method)) continue;
      if (this.matchExcludedPath(normalizeMatchPath(entryPath), basePath)) return true;
    }
    return false;
  }

  private methodMatchesExclusion(
    excluded: GlobalPrefixExcludeRoute['method'],
    method: string
  ): boolean {
    if (excluded === undefined || excluded === null) return true;
    const list = Array.isArray(excluded) ? excluded : [excluded];
    const upper = method.toUpperCase();
    return list.some(raw => {
      const value = normalizeRequestMethod(raw);
      return value === 'ALL' || value === upper;
    });
  }

  /**
   * Match an exclusion pattern against a declared route path. Static segments
   * compare exactly; `:param` matches one segment and a trailing `*` matches
   * the rest of the path.
   */
  private matchExcludedPath(pattern: string, routePath: string): boolean {
    if (pattern === routePath) return true;
    const patternSegments = pattern.split('/').filter(Boolean);
    const pathSegments = routePath.split('/').filter(Boolean);
    for (let i = 0; i < patternSegments.length; i++) {
      const patternPart = patternSegments[i];
      if (patternPart === '*') return true;
      const pathPart = pathSegments[i];
      if (pathPart === undefined) return false;
      if (patternPart.startsWith(':')) continue;
      if (patternPart !== pathPart) return false;
    }
    return patternSegments.length === pathSegments.length;
  }

  /**
   * Enable NestJS-compatible API versioning for HTTP routes. Chainable, so it
   * can be called right after `OrbitFactory.create()`:
   *
   * ```ts
   * const app = await OrbitFactory.create(AppModule);
   * app.enableVersioning({ type: VersioningType.HEADER, header: 'X-API-Version' });
   * await app.listen(3000);
   * ```
   *
   * Calling it with no arguments enables URI versioning with the default `v`
   * prefix (NestJS default). Route versions come from `@Version()` on a handler
   * or controller, or from `@Controller({ version })`; routes without explicit
   * metadata inherit `defaultVersion`. Rebuilds the route index if routes are
   * already registered.
   */
  enableVersioning(options: VersioningOptions = { type: VersioningType.URI }): this {
    const manager = new VersioningManager();
    manager.configure(options);
    this.versioningManager = manager;
    this.versioningOptions = manager.getOptions();
    this.buildRouteIndex(this.routes);
    return this;
  }

  /** Active versioning manager, or null when versioning has not been enabled. */
  getVersioningManager(): VersioningManager | null {
    return this.versioningManager;
  }

  /** Resolved versioning options (defaults applied), or null when disabled. */
  getVersioningOptions(): ResolvedVersioningOptions | null {
    return this.versioningOptions;
  }

  /** Precompute route lookup structures once at startup, not per request. */
  private buildRouteIndex(routes: RouteDefinition[]): void {
    this.staticRouteIndex.clear();
    this.compiledRoutes = [];
    const options = this.versioningOptions;
    this.hasHostRestrictedRoutes = false;

    for (const route of routes) {
      // Composition order: global prefix -> URI version prefix -> controller ->
      // method path. route.path holds [prefix]+controller+method; expand the
      // URI version on the unprefixed base path, then prepend the prefix back
      // unless the route is excluded from it.
      const basePath = this.routeBasePaths.get(route) ?? route.path;
      // Explicit metadata wins over the app default; VERSION_NEUTRAL is never
      // replaced by defaultVersion. Without versioning, versions are ignored.
      const version = options ? resolveEffectiveVersion(route.version, options) : undefined;
      const expandedPaths = options
        ? expandVersionedRoutePaths(basePath, version, options)
        : [basePath];
      const excluded = this.isExcludedFromGlobalPrefix(basePath, route.method);
      const registeredPaths = excluded || !this.globalPrefix
        ? expandedPaths
        : expandedPaths.map(p => this.prependGlobalPrefix(p));
      const hostMatchers = compileHostPatterns(route.host);
      if (hostMatchers) this.hasHostRestrictedRoutes = true;

      for (const path of registeredPaths) {
        const entry: IndexedRoute = { route, version, path, hostMatchers };
        const hasParams = path.includes(':') || path.includes('*');
        this.compiledRoutes.push({
          ...entry,
          segments: path.split('/').filter(Boolean),
          hasWildcard: path.endsWith('*'),
        });

        // Host-restricted routes also live in the static index; the hot path
        // checks host only when hasHostRestrictedRoutes is true.
        if (!hasParams && route.method !== 'ALL') {
          let byMethod = this.staticRouteIndex.get(path);
          if (!byMethod) {
            byMethod = new Map();
            this.staticRouteIndex.set(path, byMethod);
          }
          const candidates = byMethod.get(route.method);
          if (candidates) {
            candidates.push(entry);
          } else {
            byMethod.set(route.method, [entry]);
          }
        }
      }
    }
  }

  /** Registered routes (method/path/controller/handler) — used by orbit-devtools. */
  getRoutes(): RouteDefinition[] {
    return this.routes;
  }

  /** Compiled module tree — used by orbit-devtools for the module graph. */
  modules: unknown[] = [];

  setModules(modules: unknown[]): void {
    this.modules = modules;
  }

  setMiddlewareConfigurations(configs: Map<Type, MiddlewareConfiguration[]>): void {
    this.moduleMiddlewareConfigs = configs;
    
    for (const [, moduleConfigs] of configs) {
      for (const config of moduleConfigs) {
        for (const middleware of config.middlewares) {
          const fn = this.resolveMiddleware(middleware);
          const wrappedFn: MiddlewareFunction = async (request, next) => {
            const url = new URL(request.url);
            const pathname = url.pathname;
            const method = request.method.toUpperCase();
            
            if (!this.matchRouteInfo(pathname, method, config.forRoutes, config.excludeRoutes)) {
              return next();
            }
            
            return fn(request, next);
          };
          this.middlewares.push(wrappedFn);
        }
      }
    }
  }

  /**
   * Pathnames middleware patterns are matched against. Under URI versioning
   * the version segment is stripped so `forRoutes(SomeController)` (whose
   * resolved prefix has no version) still matches `/v1/...`; the raw pathname
   * is kept as well so explicitly versioned patterns keep working.
   *
   * The stripped candidate is only considered when the raw pathname resolves
   * to a registered route (or pattern), so middleware attached to a controller
   * does not fire for paths that merely share its prefix under an unregistered
   * version (e.g. `/v2/middleware` when only `/v1/middleware` exists).
   */
  private getMiddlewarePathnames(pathname: string): string[] {
    const candidates: string[] = [pathname];

    // Serve-path candidates under a global prefix: middleware declared against
    // controller paths (`forRoutes(SomeController)` -> /users) matches
    // /api/users, while patterns written with the prefix match the raw path.
    if (this.globalPrefix && pathname !== this.globalPrefix && pathname.startsWith(this.globalPrefix + '/')) {
      const strippedPrefix = pathname.slice(this.globalPrefix.length) || '/';
      if (strippedPrefix !== pathname && this.isRegisteredRoutePath(pathname)) {
        candidates.push(strippedPrefix);
      }
    }

    if (
      this.versioningOptions &&
      this.versioningOptions.type === VersioningType.URI &&
      this.versioningManager
    ) {
      const addVersionStripped = (candidate: string) => {
        const { path: stripped, version } = this.versioningManager!.stripLeadingVersionFromPath(candidate);
        if (version !== null && stripped !== candidate && this.isRegisteredRoutePath(pathname)) {
          if (!candidates.includes(stripped)) candidates.push(stripped);
          // /api/v1/users -> /api/users (prefix kept) is another useful candidate.
          if (this.globalPrefix && stripped.startsWith(this.globalPrefix + '/')) {
            const withoutPrefix = stripped.slice(this.globalPrefix.length) || '/';
            if (!candidates.includes(withoutPrefix)) candidates.push(withoutPrefix);
          }
        }
      };
      for (const candidate of [...candidates]) addVersionStripped(candidate);
    }

    return candidates;
  }

  /** Whether a concrete pathname matches any registered route pattern. */
  private isRegisteredRoutePath(pathname: string): boolean {
    const byMethod = this.staticRouteIndex.get(pathname);
    if (byMethod && byMethod.size > 0) return true;

    const segments = pathname.split('/').filter(Boolean);
    for (const compiled of this.compiledRoutes) {
      if (this.matchSegments(compiled.segments, segments, compiled.hasWildcard) !== null) {
        return true;
      }
    }
    return false;
  }

  private matchRouteInfo(
    pathname: string,
    method: string,
    forRoutes: RouteInfo[],
    excludeRoutes: RouteInfo[]
  ): boolean {
    const pathnames = this.getMiddlewarePathnames(pathname);
    for (const exclude of excludeRoutes) {
      if (pathnames.some(candidate => this.matchSingleRouteInfo(candidate, method, exclude))) {
        return false;
      }
    }

    for (const route of forRoutes) {
      if (pathnames.some(candidate => this.matchSingleRouteInfo(candidate, method, route))) {
        return true;
      }
    }

    return false;
  }

  private matchSingleRouteInfo(pathname: string, method: string, route: RouteInfo): boolean {
    if (route.method) {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const upperMethods = methods.map(m => m.toUpperCase());
      if (!upperMethods.includes(method) && !upperMethods.includes('ALL')) {
        return false;
      }
    }

    return this.matchMiddlewarePath(route.path, pathname);
  }

  use(middleware: Middleware, options?: { forRoutes?: string[]; exclude?: string[] }): this {
    const middlewareFn = this.resolveMiddleware(middleware);
    if (options?.forRoutes || options?.exclude) {
      const wrappedFn: MiddlewareFunction = async (request, next) => {
        const url = new URL(request.url);
        const pathnames = this.getMiddlewarePathnames(url.pathname);

        if (options.exclude) {
          for (const pattern of options.exclude) {
            if (pathnames.some(pathname => this.matchMiddlewarePath(pattern, pathname))) {
              return next();
            }
          }
        }

        if (options.forRoutes) {
          const matched = options.forRoutes.some(pattern =>
            pathnames.some(pathname => this.matchMiddlewarePath(pattern, pathname))
          );
          if (!matched) {
            return next();
          }
        }

        return middlewareFn(request, next);
      };
      this.middlewares.push(wrappedFn);
    } else {
      this.middlewares.push(middlewareFn);
    }
    return this;
  }

  private matchMiddlewarePath(pattern: string, pathname: string): boolean {
    if (pattern === '*' || pattern === '/*') return true;
    // Tolerate patterns without a leading slash ('users', 'users/*').
    const normalized = pattern.startsWith('/') ? pattern : '/' + pattern;
    if (normalized.endsWith('*')) {
      const prefix = normalized.slice(0, -1);
      return pathname.startsWith(prefix);
    }
    return pathname === normalized || pathname.startsWith(normalized + '/');
  }

  enableCors(options?: CorsOptions): this {
    this.use(new CorsMiddleware(options));
    return this;
  }

  useStaticAssets(options: Partial<StaticServeOptions>): this {
    this.use(new StaticMiddleware(options));
    return this;
  }

  async listen(port?: number): Promise<void> {
    const listenPort = port ?? this.options.port ?? 3000;
    const hostname = this.options.hostname || '0.0.0.0';
    const requestHandler = new RequestHandler(this.container, this.globalEnhancers, { render: this.options.render });

    await this.callLifecycleHook('onModuleInit');
    await this.callLifecycleHook('onApplicationBootstrap');

    this.server = Bun.serve({
      port: listenPort,
      hostname,
      fetch: (request: Request) => this.handleRequest(request, requestHandler),
    });

    // When port 0 is requested, reflect the ephemeral port Bun actually bound.
    this.port = listenPort === 0 && this.server?.port ? this.server.port : listenPort;
    this.setupGracefulShutdown();

    this.log(`🌌 Orbit application running at http://${hostname}:${listenPort}`);
    this.logRoutes();
  }

  async close(signal?: string): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    this.log(`Shutting down application${signal ? ` (${signal})` : ''}...`);

    await this.callLifecycleHook('beforeApplicationShutdown', signal);

    if (this.server) {
      this.server.stop();
      this.server = null;
    }

    await this.callLifecycleHook('onApplicationShutdown', signal);
    await this.callLifecycleHook('onModuleDestroy');

    for (const callback of this.shutdownCallbacks) {
      await callback(signal);
    }

    this.log('Application closed');
  }

  enableShutdownHooks(): this {
    return this;
  }

  onShutdown(callback: (signal?: string) => Promise<void> | void): this {
    this.shutdownCallbacks.push(callback);
    return this;
  }

  getContainer(): Container {
    return this.container;
  }

  /**
   * Register global enhancers imperatively (NestJS-compatible). Globals run
   * before controller-level and method-level enhancers.
   */
  useGlobalGuards(...guards: any[]): this {
    this.globalEnhancers.instances.guards.push(...guards.flat());
    return this;
  }

  useGlobalPipes(...pipes: any[]): this {
    this.globalEnhancers.instances.pipes.push(...pipes.flat());
    return this;
  }

  useGlobalInterceptors(...interceptors: any[]): this {
    this.globalEnhancers.instances.interceptors.push(...interceptors.flat());
    return this;
  }

  useGlobalFilters(...filters: any[]): this {
    this.globalEnhancers.instances.filters.push(...filters.flat());
    return this;
  }

  /** Tokens of APP_* providers collected from the module tree (set by OrbitFactory). */
  setAppEnhancerProviders(tokens: GlobalEnhancerTokens): this {
    this.globalEnhancers.tokens.guards.push(...tokens.guards);
    this.globalEnhancers.tokens.pipes.push(...tokens.pipes);
    this.globalEnhancers.tokens.interceptors.push(...tokens.interceptors);
    this.globalEnhancers.tokens.filters.push(...tokens.filters);
    return this;
  }

  /** Snapshot of registered global enhancers (tokens + instances) — for tests/devtools. */
  getGlobalEnhancers(): { tokens: GlobalEnhancerTokens; instances: { guards: any[]; pipes: any[]; interceptors: any[]; filters: any[] } } {
    return {
      tokens: { ...this.globalEnhancers.tokens },
      instances: {
        guards: [...this.globalEnhancers.instances.guards],
        pipes: [...this.globalEnhancers.instances.pipes],
        interceptors: [...this.globalEnhancers.instances.interceptors],
        filters: [...this.globalEnhancers.instances.filters],
      },
    };
  }

  getServer() {
    return this.server;
  }

  /** Underlying Bun HTTP server, or null before listen() (NestJS-compatible alias). */
  getHttpServer() {
    return this.server;
  }

  /**
   * Resolve a provider from the DI container (NestJS-compatible DI helper, not
   * a route-registration shortcut).
   *
   * @param token Provider token (class, string, symbol)
   * @param options.strict Default true: throw a clear error when the token is
   *   not registered. Pass `{ strict: false }` to receive `undefined`.
   */
  async get<T = any>(
    token: InjectionToken<T>,
    options: { strict?: boolean } = {}
  ): Promise<T> {
    const strict = options?.strict !== false;
    if (strict) {
      return this.container.resolve<T>(token);
    }
    if (!this.container.has(token)) {
      return undefined as unknown as T;
    }
    try {
      return await this.container.resolve<T>(token);
    } catch {
      return undefined as unknown as T;
    }
  }

  /** Alias of get(token, options) for NestJS parity. */
  async resolve<T = any>(
    token: InjectionToken<T>,
    options: { strict?: boolean } = {}
  ): Promise<T> {
    return this.get<T>(token, options);
  }

  private setupGracefulShutdown(): void {
    const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

    for (const signal of signals) {
      process.on(signal as any, async () => {
        await this.close(signal);
        process.exit(0);
      });
    }

    process.on('uncaughtException' as any, async (error) => {
      console.error('Uncaught Exception:', error);
      await this.close('uncaughtException');
      process.exit(1);
    });

    process.on('unhandledRejection' as any, async (reason) => {
      console.error('Unhandled Rejection:', reason);
      await this.close('unhandledRejection');
      process.exit(1);
    });
  }

  private async callLifecycleHook(hookName: string, ...args: any[]): Promise<void> {
    const providers = await this.container.getAllInstances();
    
    for (const instance of providers) {
      try {
        switch (hookName) {
          case 'onModuleInit':
            if (hasOnModuleInit(instance)) {
              await instance.onModuleInit();
            }
            break;
          case 'onModuleDestroy':
            if (hasOnModuleDestroy(instance)) {
              await instance.onModuleDestroy();
            }
            break;
          case 'onApplicationBootstrap':
            if (hasOnApplicationBootstrap(instance)) {
              await instance.onApplicationBootstrap();
            }
            break;
          case 'onApplicationShutdown':
            if (hasOnApplicationShutdown(instance)) {
              await instance.onApplicationShutdown(args[0]);
            }
            break;
          case 'beforeApplicationShutdown':
            if (hasBeforeApplicationShutdown(instance)) {
              await instance.beforeApplicationShutdown(args[0]);
            }
            break;
        }
      } catch (error) {
        console.error(`Error calling ${hookName} on provider:`, error);
      }
    }
  }

  private resolveMiddleware(middleware: Middleware): MiddlewareFunction {
    if (typeof middleware === 'function') {
      if (middleware.prototype && 'use' in middleware.prototype) {
        const MiddlewareClass = middleware as new (...args: any[]) => GalaxyMiddleware;
        return async (req, next) => {
          let instance: GalaxyMiddleware;
          if (this.container.has(MiddlewareClass)) {
            instance = await this.container.resolve(MiddlewareClass);
          } else {
            instance = new MiddlewareClass();
          }
          return instance.use(req, next);
        };
      }
      return middleware as MiddlewareFunction;
    }
    
    if (typeof middleware === 'object' && 'use' in middleware) {
      return (req, next) => middleware.use(req, next);
    }
    
    throw new Error('Invalid middleware');
  }

  private async handleRequest(request: Request, handler: RequestHandler): Promise<Response> {
    try {
      const response = this.middlewares.length === 0
        ? await this.routeRequest(request, handler)
        : await this.executeMiddlewares(request, handler, 0);
      return this.applySecurityHeaders(response);
    } catch (error) {
      return this.applySecurityHeaders(this.handleError(error));
    }
  }

  private executeMiddlewares(
    request: Request,
    handler: RequestHandler,
    index: number
  ): Promise<Response> {
    if (index < this.middlewares.length) {
      return this.middlewares[index](request, () => this.executeMiddlewares(request, handler, index + 1));
    }
    return this.routeRequest(request, handler);
  }

  private applySecurityHeaders(response: Response): Response {
    if (!this.secureHeadersRecord) return response;
    return applySecureHeaderRecord(response, this.secureHeadersRecord);
  }

  private getPathname(url: string): string {
    const start = url.indexOf('/', 8); // first slash after "scheme://"
    if (start === -1) return '/';
    const qi = url.indexOf('?', start);
    return qi === -1 ? url.slice(start) : url.slice(start, qi);
  }

  /**
   * Whether a route version applies to the request. URI versions are already
   * encoded in the registered path, so no extra filter is applied (matching
   * Nest's adapter behavior); header/media/custom versioning filters each
   * candidate using the request's extracted version.
   */
  private matchesRouteVersion(
    requestVersion: RequestVersion,
    routeVersion: VersionValue | undefined,
    options: ResolvedVersioningOptions | null
  ): boolean {
    if (!options) return true;
    if (options.type === VersioningType.URI) return true;
    return this.versioningManager!.matchesRequestVersion(requestVersion, routeVersion);
  }

  private async routeRequest(request: Request, handler: RequestHandler): Promise<Response> {
    const method = request.method;
    const pathname = this.getPathname(request.url);
    const versioning = this.versioningOptions;
    const requestVersion: RequestVersion =
      versioning && versioning.type !== VersioningType.URI
        ? this.versioningManager!.extractRequestVersion(request)
        : null;

    // Host info is only computed when at least one route is host-restricted, so
    // apps without host patterns pay nothing on the hot path.
    let hostname: string | undefined;
    const getHostname = (): string => {
      if (hostname === undefined) hostname = getRequestHostInfo(request).hostname;
      return hostname;
    };

    // Fast path: static route — map lookups in registration order, minimal allocations.
    const byMethod = this.staticRouteIndex.get(pathname);
    if (byMethod) {
      const candidates = byMethod.get(method);
      if (candidates) {
        for (const candidate of candidates) {
          if (!this.matchesRouteVersion(requestVersion, candidate.version, versioning)) continue;
          if (this.hasHostRestrictedRoutes) {
            const matchedHost = this.matchRouteHost(request, candidate, getHostname());
            if (!matchedHost.matched) continue;
          }
          try {
            return await handler.handle(candidate.route, request, OrbitApplication.EMPTY_PARAMS);
          } catch (error) {
            return this.handleError(error);
          }
        }
      }
    }

    // Fallback: param/wildcard routes, ALL routes, and edge cases such as
    // trailing slashes — preserves registration order; the first candidate
    // whose path, version and host match handles the request.
    const pathSegments = pathname.split('/').filter(Boolean);
    for (const compiled of this.compiledRoutes) {
      if (compiled.route.method !== method && compiled.route.method !== 'ALL') continue;
      if (!this.matchesRouteVersion(requestVersion, compiled.version, versioning)) continue;

      const params = this.matchSegments(compiled.segments, pathSegments, compiled.hasWildcard);
      if (params === null) continue;

      // Host is checked after the path matched so host params are only recorded
      // for the route that actually wins the request.
      if (this.hasHostRestrictedRoutes) {
        const matchedHost = this.matchRouteHost(request, compiled, getHostname());
        if (!matchedHost.matched) continue;
      }

      try {
        return await handler.handle(compiled.route, request, params);
      } catch (error) {
        return this.handleError(error);
      }
    }

    return new Response(NOT_FOUND_BODY, { status: 404, headers: JSON_RESPONSE_HEADERS });
  }

  /**
   * Evaluate a route's host constraint for a request. Records captured
   * `:param` labels on the request for `@HostParam()`. Routes without a host
   * constraint always match.
   */
  private matchRouteHost(
    request: Request,
    entry: IndexedRoute,
    hostname: string
  ): { matched: boolean } {
    if (!entry.hostMatchers) return { matched: true };
    const params = matchHostPatterns(entry.hostMatchers, hostname);
    if (params === null) return { matched: false };
    setMatchedHostParams(request, params);
    return { matched: true };
  }

  /** Shared empty params object for static routes (handlers only read it). */
  private static readonly EMPTY_PARAMS: Record<string, string> = Object.freeze({});

  private matchSegments(
    patternSegments: string[],
    pathSegments: string[],
    hasWildcard: boolean
  ): Record<string, string> | null {
    if (patternSegments.length !== pathSegments.length && !hasWildcard) {
      return null;
    }

    const params: Record<string, string> = {};

    for (let i = 0; i < patternSegments.length; i++) {
      const patternPart = patternSegments[i];
      const pathPart = pathSegments[i];

      if (patternPart === '*') {
        return params;
      }

      if (patternPart.startsWith(':')) {
        params[patternPart.slice(1)] = pathPart as string;
        continue;
      }

      if (patternPart !== pathPart) {
        return null;
      }
    }

    return params;
  }

  private handleError(error: unknown): Response {
    console.error('Request error:', error);

    if (error && typeof error === 'object' && 'getStatus' in error && 'toJSON' in error) {
      const httpError = error as { getStatus(): number; toJSON(): object };
      return new Response(
        JSON.stringify(httpError.toJSON()),
        { status: httpError.getStatus(), headers: JSON_RESPONSE_HEADERS }
      );
    }

    if (error instanceof Error) {
      return new Response(
        JSON.stringify({ statusCode: 500, message: error.message, error: error.name }),
        { status: 500, headers: JSON_RESPONSE_HEADERS }
      );
    }

    return new Response(INTERNAL_ERROR_BODY, { status: 500, headers: JSON_RESPONSE_HEADERS });
  }

  private log(message: string): void {
    if (this.logger) {
      this.logger.log(message);
    }
  }

  private logRoutes(): void {
    if (this.logger && this.routes.length > 0) {
      this.logger.log('Routes registered:');
      for (const route of this.routes) {
        this.logger.log(`  ${route.method.padEnd(7)} ${route.path}`);
      }
    }
  }
}

export interface RequestTelemetry {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  error?: { name: string; message: string; stack?: string };
}

type RequestTelemetryListener = (telemetry: RequestTelemetry) => void;

/**
 * Shared immutable JSON header/body holders. The Response constructor copies
 * headers, so reusing one Headers instance across responses is safe.
 */
const JSON_RESPONSE_HEADERS = new Headers({ 'Content-Type': 'application/json' });
const NOT_FOUND_BODY = JSON.stringify({ statusCode: 404, message: 'Not Found' });
const INTERNAL_ERROR_BODY = JSON.stringify({ statusCode: 500, message: 'Internal Server Error' });

const telemetryListeners = new Set<RequestTelemetryListener>();

/** Register a listener fired after every handled request (used by orbit-devtools). */
export function onRequestTelemetry(listener: RequestTelemetryListener): () => void {
  telemetryListeners.add(listener);
  return () => telemetryListeners.delete(listener);
}

/** True when at least one telemetry listener is registered (hot-path gate). */
export function hasRequestTelemetryListeners(): boolean {
  return telemetryListeners.size > 0;
}

export function emitRequestTelemetry(telemetry: RequestTelemetry): void {
  for (const listener of telemetryListeners) {
    try {
      listener(telemetry);
    } catch {
      // telemetry must never break request handling
    }
  }
}

export class OrbitFactory {
  static async create(
    rootModule: Type | DynamicModule,
    options: OrbitApplicationOptions = {}
  ): Promise<OrbitApplication> {
    const container = new Container();
    // Register the container itself so providers/controllers can `@Inject(Container)`
    // (and packages like orbit-cqrs can inspect `container.providersMap`).
    container.register({ provide: Container, useValue: container });
    const scanner = new ModuleScanner();
    const compiler = new ModuleCompiler(container, scanner, {
      strictModuleBoundaries: options.strictModuleBoundaries === true,
    });
    
    await compiler.compile(rootModule);
    
    const routeExplorer = new RouteExplorer(container);
    const allModules = scanner.getAllModules();
    
    const allControllers: Type[] = [];
    for (const module of allModules) {
      allControllers.push(...module.controllers);
    }
    
    const routes = await routeExplorer.explore(allControllers);
    
    const app = new OrbitApplication(container, options);
    // Register the application instance itself so non-HTTP handlers (GraphQL,
    // WebSockets, microservices) can read global enhancers registered
    // imperatively via app.useGlobalGuards()/useGlobalInterceptors().
    container.register({ provide: OrbitApplication, useValue: app });
    app.setAppEnhancerProviders(compiler.getAppEnhancerProviders());
    app.setRoutes(routes);
    
    // compiled module tree — used by orbit-devtools for the module graph
    app.setModules(allModules.map((m) => ({
      name: (m.metatype as any).name,
      controllers: (m.controllers as any[]).map((c) => c?.name ?? String(c)),
      providers: (m.providers as any[]).map((pr) => String('provide' in (pr as any) ? (pr as any).provide : pr)),
      imports: (m.imports as any[]).map((im) => im.metatype?.name ?? String(im)),
      exports: (m.exports as any[]).map((ex) => String(ex)),
    })));
    
    const middlewareConfigs = compiler.getMiddlewareConfigurations();
    app.setMiddlewareConfigurations(middlewareConfigs);
    
    return app;
  }
}

/** @deprecated Use OrbitFactory instead. */
export const BunFactory = OrbitFactory;
export const GalaxyFactory = OrbitFactory;
export type GalaxyApplication = OrbitApplication;
