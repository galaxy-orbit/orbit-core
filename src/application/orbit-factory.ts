import 'reflect-metadata';
import { applySecureHeaderRecord, buildSecureHeaders, type SecureHeaderOptions } from '@galaxy-stack/orbit-common';
import type { Type } from '../interfaces/type.interface';
import type { DynamicModule } from '../interfaces/module.interface';
import { Container } from '../container/container';
import { ModuleScanner, ModuleCompiler } from '../module/module-scanner';
import { RouteExplorer, RequestHandler, type RouteDefinition } from '../router/route-explorer';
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

/** A route plus the concrete path/version it is registered under. */
interface IndexedRoute {
  route: RouteDefinition;
  /** Effective version (explicit metadata or app default); undefined = unversioned. */
  version: VersionValue | undefined;
  /** Concrete path: expanded with the version segment for URI versioning. */
  path: string;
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
    this.buildRouteIndex(routes);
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

    for (const route of routes) {
      // Explicit metadata wins over the app default; VERSION_NEUTRAL is never
      // replaced by defaultVersion. Without versioning, versions are ignored.
      const version = options ? resolveEffectiveVersion(route.version, options) : undefined;
      const registeredPaths = options
        ? expandVersionedRoutePaths(route.path, version, options)
        : [route.path];

      for (const path of registeredPaths) {
        const entry: IndexedRoute = { route, version, path };
        const hasParams = path.includes(':') || path.includes('*');
        this.compiledRoutes.push({
          ...entry,
          segments: path.split('/').filter(Boolean),
          hasWildcard: path.endsWith('*'),
        });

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
    if (
      !this.versioningOptions ||
      this.versioningOptions.type !== VersioningType.URI ||
      !this.versioningManager
    ) {
      return [pathname];
    }
    const { path: stripped, version } = this.versioningManager.stripLeadingVersionFromPath(pathname);
    if (version !== null && stripped !== pathname && this.isRegisteredRoutePath(pathname)) {
      return [pathname, stripped];
    }
    return [pathname];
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
      fetch: async (request: Request) => {
        return this.handleRequest(request, requestHandler);
      },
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

    // Fast path: static route — map lookups in registration order, zero allocations.
    const byMethod = this.staticRouteIndex.get(pathname);
    if (byMethod) {
      const candidates = byMethod.get(method);
      if (candidates) {
        for (const candidate of candidates) {
          if (!this.matchesRouteVersion(requestVersion, candidate.version, versioning)) continue;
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
    // whose path and version match handles the request.
    const pathSegments = pathname.split('/').filter(Boolean);
    for (const compiled of this.compiledRoutes) {
      if (compiled.route.method !== method && compiled.route.method !== 'ALL') continue;
      if (!this.matchesRouteVersion(requestVersion, compiled.version, versioning)) continue;

      const params = this.matchSegments(compiled.segments, pathSegments, compiled.hasWildcard);
      if (params !== null) {
        try {
          return await handler.handle(compiled.route, request, params);
        } catch (error) {
          return this.handleError(error);
        }
      }
    }

    return new Response(
      JSON.stringify({ statusCode: 404, message: 'Not Found' }),
      { status: 404, headers: { 'Content-Type': 'application/json' } }
    );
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
        { status: httpError.getStatus(), headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (error instanceof Error) {
      return new Response(
        JSON.stringify({ statusCode: 500, message: error.message, error: error.name }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ statusCode: 500, message: 'Internal Server Error' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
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

const telemetryListeners = new Set<RequestTelemetryListener>();

/** Register a listener fired after every handled request (used by orbit-devtools). */
export function onRequestTelemetry(listener: RequestTelemetryListener): () => void {
  telemetryListeners.add(listener);
  return () => telemetryListeners.delete(listener);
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
