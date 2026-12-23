import 'reflect-metadata';
import { emitRequestTelemetry, hasRequestTelemetryListeners } from '../application/orbit-factory';
import type { Type } from '../interfaces/type.interface';
import type { HttpMethod } from '../decorators/http-methods.decorator';
import { METADATA_KEYS } from '../metadata/constants';
import { Reflector } from '../metadata/reflection';
import { Container } from '../container/container';
import {
  ExecutionContextImpl,
  ExecutionPipeline,
  type ExecutionContext,
  type GlobalEnhancerRegistry,
  type GlobalEnhancerInstances,
} from '../pipeline/execution-pipeline';
import { HttpException } from '../exceptions/http.exception';
import {
  ParamType,
  getParamMetadata as readParamMetadata,
  getHeaders,
  getHttpCode,
  getRedirect,
  getRender,
  REQUEST,
  VERSION_METADATA,
  type ParamMetadata as DecoratorParamMetadata,
  type VersionValue,
} from '@galaxy-stack/orbit-common';
import type { RenderHook } from '../application/orbit-factory';
import { getMatchedHostParams, getRequestHostInfo } from './host-matcher';

export interface RouteDefinition {
  /** Served path (includes the global prefix when configured; no URI version prefix). */
  path: string;
  method: HttpMethod;
  controller: Type;
  methodName: string;
  handler: Function;
  /**
   * Explicit API version declared by the handler (`@Version` on the method
   * takes priority) or the controller (`@Controller({ version })` / class-level
   * `@Version`). `undefined` means "no explicit version"; the app default
   * version (when versioning is enabled) applies at routing time.
   */
  version?: VersionValue;
  /**
   * Host pattern(s) restricting this route (`@Controller({ host })` or
   * `@Get({ path, host })`; a method-level host overrides the controller's).
   * `undefined` means the route matches any host.
   */
  host?: string | string[];
}

/**
 * Normalized parameter metadata used by RequestHandler. Extends the shared
 * decorator metadata with the extra argument kinds (file/files) so handlers
 * can declare multipart uploads.
 */
export type ParamMetadata = DecoratorParamMetadata;

export interface RequestHandlerOptions {
  /** View engine hook used by @Render(). */
  render?: RenderHook;
}

interface CachedParamInfo {
  sorted: ParamMetadata[];
  maxIndex: number;
  hasQuery: boolean;
  hasBody: boolean;
  hasHeaders: boolean;
  /** True when a multipart/form body must be parsed. */
  hasFile: boolean;
  /** True when a parameter requires async resolution (body/form/file/custom factory). */
  hasAsync: boolean;
  /** True when any parameter carries inline pipes. */
  hasInlinePipes: boolean;
  /** True when any parameter carries a decorator-level validation schema. */
  hasSchema: boolean;
  /** True when the handler declares @Res() / @Response(). */
  hasResponse: boolean;
  /** True when a custom param decorator factory needs an ExecutionContext. */
  hasFactory: boolean;
}

interface CachedHttpMetadata {
  redirect?: { url: string; statusCode: number };
  render?: string;
  httpCode?: number;
  headers?: Record<string, string>;
  /** True when any @HttpCode/@Header/@Redirect/@Render metadata exists. */
  hasAny: boolean;
}

const ROUTE_PARAMS_KEY = 'orbit:route:params';

/**
 * Fast query-string parser: avoids allocating URLSearchParams/entries for the
 * common well-formed case. Falls back to URLSearchParams on malformed percent
 * encoding so invalid input still matches the platform parser.
 * Semantics: '+' -> space, percent-decoding, last duplicate key wins, empty
 * values preserved, ';' is not a separator.
 */
function parseQueryParams(url: string): Record<string, string> {
  const qi = url.indexOf('?');
  if (qi === -1 || qi + 1 >= url.length) return {};
  const query = url.slice(qi + 1);
  const params: Record<string, string> = {};
  let start = 0;
  const len = query.length;
  while (start < len) {
    let end = query.indexOf('&', start);
    if (end === -1) end = len;
    if (end > start) {
      const pair = query.slice(start, end);
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
      let key: string;
      let value: string;
      try {
        key = rawKey.includes('%') || rawKey.includes('+')
          ? decodeURIComponent(rawKey.replace(/\+/g, ' '))
          : rawKey;
        value = rawValue.includes('%') || rawValue.includes('+')
          ? decodeURIComponent(rawValue.replace(/\+/g, ' '))
          : rawValue;
      } catch {
        return Object.fromEntries(new URLSearchParams(query));
      }
      params[key] = value;
    }
    start = end + 1;
  }
  return params;
}

export class RouteExplorer {
  private routes: RouteDefinition[] = [];

  constructor(private container: Container) {}

  async explore(controllers: Type[]): Promise<RouteDefinition[]> {
    this.routes = [];

    for (const controller of controllers) {
      await this.exploreController(controller);
    }

    return this.routes;
  }

  private async exploreController(controller: Type): Promise<void> {
    const controllerPath = Reflector.getControllerPath(controller);
    const controllerHost = Reflector.getControllerHost(controller);
    const prototype = controller.prototype;
    const methodNames = Object.getOwnPropertyNames(prototype).filter(
      name => name !== 'constructor' && typeof prototype[name] === 'function'
    );

    for (const methodName of methodNames) {
      const routePath = Reflect.getMetadata(METADATA_KEYS.ROUTE_PATH, prototype, methodName);
      const routeMethod = Reflect.getMetadata(METADATA_KEYS.ROUTE_METHOD, prototype, methodName) as HttpMethod;

      if (routePath !== undefined && routeMethod) {
        const fullPath = this.joinPaths(controllerPath, routePath);
        const handler = prototype[methodName];

        const route: RouteDefinition = {
          path: fullPath,
          method: routeMethod,
          controller,
          methodName,
          handler,
        };

        const methodHost = Reflect.getMetadata(METADATA_KEYS.ROUTE_HOST, prototype, methodName) as
          | string
          | string[]
          | undefined;
        // A method-level host overrides the controller host; without one the
        // controller constraint applies to every route.
        const host = methodHost !== undefined ? methodHost : controllerHost;
        if (host !== undefined) {
          route.host = host;
        }

        const version = this.resolveRouteVersion(controller, prototype, methodName, handler);
        if (version !== undefined) {
          route.version = version;
        }

        this.routes.push(route);
      }
    }
  }

  /**
   * Explicit version resolution: method-level `@Version` (stored on the handler
   * function, or keyed on prototype+method) overrides the controller version
   * (`@Controller({ version })` or class-level `@Version`).
   */
  private resolveRouteVersion(
    controller: Type,
    prototype: any,
    methodName: string,
    handler: Function
  ): VersionValue | undefined {
    const methodVersion =
      Reflect.getMetadata(VERSION_METADATA, handler) ??
      Reflect.getMetadata(VERSION_METADATA, prototype, methodName);
    if (methodVersion !== undefined) return methodVersion as VersionValue;
    return Reflect.getMetadata(VERSION_METADATA, controller) as VersionValue | undefined;
  }

  private joinPaths(...paths: string[]): string {
    const joined = paths
      .map(p => p.replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .join('/');
    return '/' + joined;
  }

  getParamMetadata(target: Object, methodName: string): ParamMetadata[] {
    return readParamMetadata(target, methodName) as ParamMetadata[];
  }
}

/**
 * Lightweight Response-like object passed to @Res() handlers. Orbit handlers
 * can either return a web Response or mutate this controller and return
 * undefined (in which case its buffered body/status/headers are sent).
 */
export class OrbitResponse {
  statusCode = 200;
  /** Lazily created: handlers that never touch @Res() pay no Headers allocation. */
  private headersMap: Headers | null = null;
  private bodyValue: BodyInit | null = null;
  private hasBody = false;
  sent = false;

  constructor(private readonly request?: Request) {}

  private ensureHeaders(): Headers {
    return (this.headersMap ??= new Headers());
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  header(name: string, value: string): this {
    this.ensureHeaders().set(name, value);
    return this;
  }
  setHeader(name: string, value: string): this {
    this.ensureHeaders().set(name, value);
    return this;
  }
  getHeader(name: string): string | null {
    return this.headersMap?.get(name) ?? null;
  }
  removeHeader(name: string): this {
    this.headersMap?.delete(name);
    return this;
  }

  json(body: any): this {
    this.bodyValue = JSON.stringify(body);
    this.hasBody = true;
    if (!this.headersMap?.has('content-type')) {
      this.ensureHeaders().set('content-type', 'application/json');
    }
    this.sent = true;
    return this;
  }

  send(body?: any): this {
    if (body === undefined || body === null) {
      this.bodyValue = null;
    } else if (typeof body === 'string') {
      this.bodyValue = body;
    } else if (body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob || body instanceof ReadableStream) {
      this.bodyValue = body as BodyInit;
    } else {
      this.bodyValue = JSON.stringify(body);
      if (!this.headersMap?.has('content-type')) {
        this.ensureHeaders().set('content-type', 'application/json');
      }
    }
    this.hasBody = true;
    this.sent = true;
    return this;
  }

  end(body?: any): this {
    return this.send(body);
  }

  redirect(url: string, status = 302): this {
    this.statusCode = status;
    this.ensureHeaders().set('location', url);
    this.bodyValue = null;
    this.hasBody = false;
    this.sent = true;
    return this;
  }

  /** True when at least one header was buffered on this controller. */
  hasHeaders(): boolean {
    const headers = this.headersMap;
    if (headers === null) return false;
    for (const _ of headers.keys()) return true;
    return false;
  }

  /** Iterate over buffered headers (used to merge guard/interceptor headers). */
  forEachHeader(callback: (name: string, value: string) => void): void {
    this.headersMap?.forEach((value, name) => callback(name, value));
  }

  /** Build the Response buffered in this controller. */
  toResponse(): Response {
    const body = this.hasBody ? this.bodyValue : null;
    if (this.headersMap === null) return new Response(body, { status: this.statusCode });
    return new Response(body, { status: this.statusCode, headers: this.headersMap });
  }
}

export class RequestHandler {
  private pipeline: ExecutionPipeline;
  private readonly renderHook?: RenderHook;

  constructor(
    private container: Container,
    globalEnhancers?: GlobalEnhancerRegistry,
    options: RequestHandlerOptions = {}
  ) {
    this.pipeline = new ExecutionPipeline(container, globalEnhancers);
    this.renderHook = options.render;
  }

  /** Sorted param metadata per controller+method, computed once. */
  private paramCache = new WeakMap<Type, Map<string, CachedParamInfo>>();
  /** Compiled @HttpCode/@Header/@Redirect/@Render metadata per controller+method. */
  private httpMetaCache = new WeakMap<Type, Map<string, CachedHttpMetadata>>();

  private getHttpMetadata(target: Object, methodName: string): CachedHttpMetadata {
    const controllerClass = (target as any).constructor as Type;
    let byMethod = this.httpMetaCache.get(controllerClass);
    if (!byMethod) {
      byMethod = new Map();
      this.httpMetaCache.set(controllerClass, byMethod);
    }
    let meta = byMethod.get(methodName);
    if (!meta) {
      const redirect = getRedirect(target, methodName);
      const render = getRender(target, methodName);
      const httpCode = getHttpCode(target, methodName);
      const headers = getHeaders(target, methodName);
      const hasHeaders = headers && Object.keys(headers).length > 0;
      meta = {
        redirect,
        render,
        httpCode,
        headers: hasHeaders ? headers : undefined,
        hasAny: Boolean(redirect || render || httpCode || hasHeaders),
      };
      byMethod.set(methodName, meta);
    }
    return meta;
  }

  private getCachedParams(controllerClass: Type, methodName: string): CachedParamInfo {
    let byMethod = this.paramCache.get(controllerClass);
    if (!byMethod) {
      byMethod = new Map();
      this.paramCache.set(controllerClass, byMethod);
    }
    let info = byMethod.get(methodName);
    if (!info) {
      const metadata = this.getParamMetadata(controllerClass.prototype, methodName);
      const sorted = [...metadata].sort((a, b) => a.index - b.index);
      const maxIndex = sorted.length > 0 ? Math.max(...sorted.map(m => m.index)) : -1;
      const hasFile = sorted.some(m => m.type === ParamType.FILE || m.type === ParamType.FILES);
      const hasResponse = sorted.some(m => m.type === ParamType.RESPONSE);
      const hasInlinePipes = sorted.some(m => (m.pipes?.length ?? 0) > 0);
      const hasSchema = sorted.some(m => m.schema !== undefined);
      const hasFactory = sorted.some(m => m.type === ParamType.CUSTOM && !!m.factory);
      info = {
        sorted,
        maxIndex,
        hasQuery: sorted.some(m => m.type === ParamType.QUERY),
        hasBody: sorted.some(m => m.type === ParamType.BODY),
        hasHeaders: sorted.some(m => m.type === ParamType.HEADERS),
        hasFile,
        // Query/headers/ip/session/custom host params resolve synchronously in
        // resolveParamsSync; only bodies, uploads and custom factories need
        // the async path.
        hasAsync:
          hasFile ||
          hasFactory ||
          sorted.some(m => m.type === ParamType.BODY || m.type === ParamType.FILE || m.type === ParamType.FILES),
        hasInlinePipes,
        hasSchema,
        hasResponse,
        hasFactory,
      };
      byMethod.set(methodName, info);
    }
    return info;
  }

  async handle(
    route: RouteDefinition,
    request: Request,
    pathParams: Record<string, string>
  ): Promise<Response> {
    // Request-scoped providers (and the REQUEST token) need their own
    // AsyncLocalStorage scope per request. Fully static apps with no enhancers
    // skip the ALS/Map allocation entirely. Routes with guards/pipes/
    // interceptors/filters (or inline parameter pipes) still open a scope even
    // when the container looks static: an enhancer class may be REQUEST-scoped
    // and only auto-registered when the pipeline resolves it on first use.
    if (
      !this.container.hasRequestScopedProviders() &&
      !this.pipeline.hasEnhancers(route.controller, route.methodName) &&
      !this.getCachedParams(route.controller, route.methodName).hasInlinePipes
    ) {
      return this.handleInScope(route, request, pathParams);
    }
    return this.container.runWithRequestScope(() => {
      this.container.setRequestValue(REQUEST, request);
      return this.handleInScope(route, request, pathParams);
    });
  }

  private async handleInScope(
    route: RouteDefinition,
    request: Request,
    pathParams: Record<string, string>
  ): Promise<Response> {
    // Telemetry listeners are global and may be registered after listen(); check
    // the live count, but skip Date.now()/object allocation when nobody listens.
    const telemetry = hasRequestTelemetryListeners();
    const startedAt = telemetry ? Date.now() : 0;
    let telemetryError: { name: string; message: string; stack?: string } | undefined;

    try {
      const controllerInstance = this.container.resolveIfReady(route.controller)
        ?? await this.container.resolve(route.controller);
      const paramInfo = this.getCachedParams(route.controller, route.methodName);
      const hasPipes = this.pipeline.hasPipes(route.controller, route.methodName);
      const needsAsyncArgs = paramInfo.hasAsync || hasPipes || paramInfo.hasInlinePipes || paramInfo.hasSchema;
      // The response controller is only observable through @Res() or through
      // guards/interceptors that call context.getResponse() (e.g. throttler
      // rate-limit headers). When neither exists, skip the allocation; its
      // Headers map is lazy either way.
      const needsResponseController = paramInfo.hasResponse || this.pipeline.hasEnhancers(route.controller, route.methodName);
      const responseController = needsResponseController ? new OrbitResponse(request) : null;

      const meta = this.getHttpMetadata(route.controller.prototype, route.methodName);
      const method = controllerInstance[route.methodName];

      // Fast path: only path/request params and no pipes — resolve arguments
      // synchronously without parsing query string, body or headers.
      const handlerFn = needsAsyncArgs
        ? async () => {
            const args = await this.resolveParamsAsync(
              paramInfo,
              request,
              pathParams,
              controllerInstance,
              route,
              hasPipes,
              responseController
            );
            const result = await method.apply(controllerInstance, args);
            return this.normalizeResResult(result, responseController, paramInfo.hasResponse);
          }
        : () => {
            const args = this.resolveParamsSync(paramInfo, request, pathParams, responseController);
            const result = method.apply(controllerInstance, args);
            if (result !== null && typeof result === 'object' && typeof (result as any).then === 'function') {
              return (result as Promise<any>).then((resolved) =>
                this.normalizeResResult(resolved, responseController, paramInfo.hasResponse)
              );
            }
            return this.normalizeResResult(result, responseController, paramInfo.hasResponse);
          };

      const response = await this.pipeline.execute(
        request,
        route.controller,
        controllerInstance,
        route.handler,
        route.methodName,
        handlerFn,
        responseController
      );

      // Headers written by guards/interceptors/filters through
      // context.getResponse() (OrbitResponse) are merged into the final
      // response, including error responses (e.g. Retry-After on 429).
      const withControllerHeaders = this.mergeControllerHeaders(response, responseController);
      const metaResult = this.applyHttpMetadata(withControllerHeaders, meta, request);
      const finalResponse = metaResult instanceof Response ? metaResult : await metaResult;

      if (telemetry) {
        emitRequestTelemetry({
          method: request.method,
          path: route.path,
          status: finalResponse.status,
          durationMs: Date.now() - startedAt,
        });
      }

      return finalResponse;
    } catch (error) {
      if (telemetry) {
        telemetryError = {
          name: (error as any)?.name ?? 'Error',
          message: (error as any)?.message ?? String(error),
          stack: (error as any)?.stack,
        };
        emitRequestTelemetry({
          method: request.method,
          path: route.path,
          status: 500,
          durationMs: Date.now() - startedAt,
          error: telemetryError,
        });
      }
      throw error;
    }
  }

  /** Copy headers buffered on the response controller onto a Response. */
  private mergeControllerHeaders(response: Response, controller: OrbitResponse | null): Response {
    if (controller === null || !controller.hasHeaders()) return response;
    const headers = new Headers(response.headers);
    controller.forEachHeader((name, value) => headers.set(name, value));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  /**
   * When the handler uses @Res() and returns undefined, send whatever the
   * controller buffered (or 204 if it sent nothing). Returning a Response
   * directly always wins (no double send).
   */
  private normalizeResResult(
    result: any,
    responseController: OrbitResponse | null,
    hasResponseParam = false
  ): any {
    if (!responseController || !hasResponseParam) return result;
    if (result instanceof Response) return result;
    if (result === undefined || result === null) {
      if (responseController.sent) return responseController.toResponse();
      if (responseController.statusCode !== 200 || responseController.getHeader('location')) {
        return responseController.toResponse();
      }
      return new Response(null, { status: 204 });
    }
    return result;
  }

  private getParamMetadata(target: Object, methodName: string): ParamMetadata[] {
    return (Reflect.getMetadata(ROUTE_PARAMS_KEY, target, methodName) || []) as ParamMetadata[];
  }

  /**
   * Synchronous argument resolution for handlers without pipes, bodies,
   * uploads or custom decorator factories: @Param/@Req/@Res plus @Query,
   * @Headers, @Ip, @Session and @HostParam.
   */
  private resolveParamsSync(
    info: CachedParamInfo,
    request: Request,
    pathParams: Record<string, string>,
    responseController: OrbitResponse | null = null
  ): any[] {
    if (info.maxIndex < 0) {
      return [];
    }

    const args: any[] = new Array(info.maxIndex + 1).fill(undefined);
    let queryParams: Record<string, string> | undefined;
    let headers: Record<string, string> | undefined;
    for (const param of info.sorted) {
      switch (param.type) {
        case ParamType.PARAM:
          args[param.index] = param.data ? pathParams[param.data] : pathParams;
          break;
        case ParamType.REQUEST:
          args[param.index] = request;
          break;
        case ParamType.RESPONSE:
          args[param.index] = responseController;
          break;
        case ParamType.QUERY:
          queryParams ??= parseQueryParams(request.url);
          args[param.index] = param.data ? queryParams[param.data] : queryParams;
          break;
        case ParamType.HEADERS:
          headers ??= Object.fromEntries(request.headers.entries());
          args[param.index] = param.data ? headers[String(param.data).toLowerCase()] : headers;
          break;
        case ParamType.IP:
          args[param.index] = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
          break;
        case ParamType.SESSION:
          args[param.index] = this.resolveSession(request);
          break;
        case ParamType.CUSTOM:
          args[param.index] = param.hostParam
            ? this.resolveHostParam(param.data, request)
            : pathParams[param.data];
          break;
        default:
          args[param.index] = undefined;
      }
    }
    return args;
  }

  /**
   * Asynchronous argument resolution. Query string, body, headers and
   * multipart forms are parsed lazily — only when at least one parameter
   * decorator needs them.
   */
  private async resolveParamsAsync(
    info: CachedParamInfo,
    request: Request,
    pathParams: Record<string, string>,
    controllerInstance: any,
    route: RouteDefinition,
    hasPipes: boolean,
    responseController: OrbitResponse | null
  ): Promise<any[]> {
    if (info.maxIndex < 0) {
      return [];
    }

    const queryParams = info.hasQuery ? parseQueryParams(request.url) : undefined;

    let body: any = undefined;
    let formData: FormData | undefined;
    const needsContentType = info.hasFile || info.hasBody;
    const contentType = needsContentType ? (request.headers.get('content-type') || '') : '';
    const isMultipart = needsContentType && contentType.includes('multipart/form-data');

    const hasRequestBody = request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE';
    if (isMultipart && (info.hasFile || info.hasBody)) {
      try {
        formData = await request.formData();
        const plain: Record<string, any> = {};
        const files: Record<string, File[]> = {};
        formData.forEach((value, key) => {
          if (typeof value === 'string') {
            plain[key] = value;
          } else {
            (files[key] ||= []).push(value as File);
            plain[key] = plain[key] === undefined ? value : [plain[key], value];
          }
        });
        body = Object.assign(plain, { __files: files });
      } catch {
        body = undefined;
        formData = undefined;
      }
    } else if (info.hasBody && hasRequestBody) {
      try {
        if (contentType.includes('application/json')) {
          body = await request.json();
        } else if (contentType.includes('application/x-www-form-urlencoded') && typeof (request as any).formData === 'function') {
          const fd = await request.formData();
          const plain: Record<string, any> = {};
          fd.forEach((value, key) => { plain[key] = value; });
          body = plain;
        } else {
          body = await request.text();
        }
      } catch {
        body = undefined;
      }
    }

    let headers: Record<string, string> | undefined;
    if (info.hasHeaders) {
      headers = Object.fromEntries(request.headers.entries());
    }

    // Only custom param decorator factories receive an ExecutionContext;
    // skip constructing it for every other handler.
    let executionContext: ExecutionContextImpl | undefined;
    const args: any[] = new Array(info.maxIndex + 1).fill(undefined);

    for (const param of info.sorted) {
      let value: any;
      let paramType: 'body' | 'query' | 'param' | 'custom' = 'custom';

      switch (param.type) {
        case ParamType.BODY:
          value = param.data ? body?.[param.data] : body;
          paramType = 'body';
          break;
        case ParamType.QUERY:
          value = param.data ? queryParams![param.data] : queryParams;
          paramType = 'query';
          break;
        case ParamType.PARAM:
          value = param.data ? pathParams[param.data] : pathParams;
          paramType = 'param';
          break;
        case ParamType.HEADERS:
          value = param.data ? headers![param.data.toLowerCase()] : headers;
          break;
        case ParamType.REQUEST:
          value = request;
          break;
        case ParamType.RESPONSE:
          value = responseController;
          break;
        case ParamType.IP:
          value = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
          break;
        case ParamType.SESSION:
          value = this.resolveSession(request);
          break;
        case ParamType.FILE:
          value = this.resolveUploadedFile(param, formData, body, pathParams);
          break;
        case ParamType.FILES:
          value = this.resolveUploadedFiles(param, formData, body, pathParams);
          break;
        case ParamType.CUSTOM: {
          if (param.hostParam) {
            value = this.resolveHostParam(param.data, request);
          } else if (param.factory) {
            executionContext ??= new ExecutionContextImpl(
              request,
              route.controller,
              route.handler,
              responseController
            );
            value = await param.factory(param.data, executionContext);
          } else {
            value = pathParams[param.data];
          }
          break;
        }
        default:
          value = undefined;
      }

      const inlinePipes = param.pipes ?? [];
      if (hasPipes || inlinePipes.length > 0 || param.schema !== undefined) {
        const transformedValue = await this.pipeline.transformWithPipes(
          value,
          { type: paramType, data: param.data, metatype: param.metatype, schema: param.schema },
          route.controller,
          controllerInstance,
          route.methodName,
          inlinePipes
        );
        args[param.index] = transformedValue;
      } else {
        args[param.index] = value;
      }
    }

    return args;
  }

  private static readonly sessionStore = new WeakMap<Request, Record<string, any>>();

  /** Session object attached by session middleware, or a per-request object. */
  private resolveSession(request: Request): Record<string, any> {
    const existing = (request as any).session;
    if (existing && typeof existing === 'object') return existing;
    let session = (request as any).__session;
    if (!session || typeof session !== 'object') {
      session = RequestHandler.sessionStore.get(request) ?? {};
      RequestHandler.sessionStore.set(request, session);
      try {
        (request as any).__session = session;
      } catch {
        // non-extensible Request — the WeakMap keeps the session per request
      }
    }
    return session;
  }

  private resolveHostParam(property: string | undefined, request: Request): any {
    const { hostname, rawHostHeader } = getRequestHostInfo(request);
    // @HostParam('sub') returns the label captured by the route's host pattern
    // (:sub.example.com -> sub='acme') when the request matched one.
    const matched = getMatchedHostParams(request);
    if (!property) return hostname;
    if (property === 'host') return hostname;
    if (property === 'hostname') return rawHostHeader || hostname;
    if (matched && property in matched) return matched[property];
    const parts = hostname.split('.');
    // Fallback without a host pattern: first label for sub.example.com.
    if (parts.length > 1) return parts[0];
    return undefined;
  }

  private resolveUploadedFile(
    param: ParamMetadata,
    formData: FormData | undefined,
    body: any,
    pathParams: Record<string, string>
  ): File | undefined {
    const field = param.data || 'file';
    if (formData) {
      const value = formData.get(field);
      if (value instanceof File) return value;
      if (value !== null && value !== undefined) return value as any;
      // Fall back to the first uploaded file when the field name differs.
      for (const [, entry] of formData.entries()) {
        if ((entry as any) instanceof File) return entry as unknown as File;
      }
      return undefined;
    }
    if (body?.__files) {
      const files = body.__files[field] || Object.values(body.__files)[0];
      return Array.isArray(files) ? files[0] : files;
    }
    return (body && typeof body === 'object' && field in body ? body[field] : undefined) ?? undefined;
  }

  private resolveUploadedFiles(
    param: ParamMetadata,
    formData: FormData | undefined,
    body: any,
    pathParams: Record<string, string>
  ): File[] {
    const field = param.data;
    const files: File[] = [];
    if (formData) {
      if (field) {
        for (const entry of formData.getAll(field)) {
          if ((entry as any) instanceof File) files.push(entry as File);
        }
      } else {
        for (const [, entry] of formData.entries()) {
          if ((entry as any) instanceof File) files.push(entry as unknown as File);
        }
      }
      return files;
    }
    if (body?.__files) {
      if (field) {
        const value = body.__files[field];
        return Array.isArray(value) ? value : value ? [value] : [];
      }
      for (const value of Object.values(body.__files)) {
        if (Array.isArray(value)) files.push(...(value as File[]));
        else if (value) files.push(value as File);
      }
      return files;
    }
    if (body && typeof body === 'object') {
      const value = field ? body[field] : undefined;
      if (Array.isArray(value)) return value;
      if (value) return [value];
    }
    return files;
  }

  /**
   * Sync for the common @HttpCode/@Header case; returns a Promise only for
   * @Redirect (dynamic) and @Render, which must read the handler body.
   */
  private applyHttpMetadata(
    response: Response,
    meta: CachedHttpMetadata,
    request?: Request
  ): Response | Promise<Response> {
    if (!meta.hasAny) return response;

    if (meta.redirect) {
      return this.applyRedirectMetadata(response, meta.redirect, meta);
    }

    if (meta.render) {
      return this.applyRenderMetadata(response, meta.render, meta, request);
    }

    const httpCode = meta.httpCode;
    const customHeaders = meta.headers;

    if (!httpCode && !customHeaders) {
      return response;
    }

    const newHeaders = new Headers(response.headers);
    if (customHeaders) {
      for (const [key, value] of Object.entries(customHeaders)) {
        newHeaders.set(key, value);
      }
    }

    // @HttpCode() declares the SUCCESS status of the handler. Overwriting a failure with it turned
    // a rejected body into a fake success: a POST with @HttpCode(201) whose ZodValidationPipe
    // rejected the payload answered 201 while the body still carried the 400.
    const status = response.status >= 400 ? response.status : (httpCode || response.status);

    return new Response(response.body, {
      status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  }

  /** @Redirect(url, status): static url, or read { url, statusCode } from the handler body. */
  private async applyRedirectMetadata(
    response: Response,
    redirect: { url: string; statusCode: number },
    meta: CachedHttpMetadata
  ): Promise<Response> {
    let url = redirect.url;
    let statusCode = redirect.statusCode;
    let redirectResponse: Response | undefined;

    if (redirect.url) {
      // Static redirect: ignore the handler body.
      redirectResponse = new Response(null, { status: statusCode, headers: { location: url } });
    } else {
      // Dynamic redirect: read the URL from the handler result.
      const text = await response.text().catch(() => '');
      let parsed: any;
      try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
      if (typeof parsed === 'string') {
        url = parsed;
      } else if (parsed && typeof parsed === 'object') {
        url = parsed.url ?? parsed.location ?? '';
        if (typeof parsed.statusCode === 'number') statusCode = parsed.statusCode;
      }
      if (!url) {
        return this.applyHeaders(new Response(null, { status: 500 }), meta);
      }
      redirectResponse = new Response(null, { status: statusCode, headers: { location: url } });
    }

    // Keep headers declared with @Header() and set Location.
    const headers = new Headers(response.headers);
    headers.delete('content-type');
    headers.delete('content-length');
    headers.set('location', url);
    if (meta.headers) {
      for (const [key, value] of Object.entries(meta.headers)) headers.set(key, value);
    }
    return new Response(null, { status: redirectResponse.status, headers });
  }

  private async applyRenderMetadata(
    response: Response,
    render: string,
    meta: CachedHttpMetadata,
    request?: Request
  ): Promise<Response> {
    const text = await response.text().catch(() => '');
    let data: any;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }

    if (!this.renderHook) {
      return new Response(
        JSON.stringify({
          statusCode: 501,
          message: `Render is not configured: no view engine registered for template "${render}". Provide the \`render\` option to OrbitFactory.create()/OrbitApplication.`,
          template: render,
        }),
        { status: 501, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const rendered = await this.renderHook(render, data, request as Request);
    const renderedResponse = rendered instanceof Response
      ? rendered
      : new Response(rendered, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    return this.applyHeaders(renderedResponse, meta);
  }

  private applyHeaders(response: Response, meta: CachedHttpMetadata): Response {
    const customHeaders = meta.headers;
    if (!customHeaders) return response;
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(customHeaders)) headers.set(key, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}