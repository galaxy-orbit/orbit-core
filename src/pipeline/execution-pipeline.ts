import 'reflect-metadata';
import type { Container } from '../container/container';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import { HttpException } from '../exceptions/http.exception';
import { ValidationPipe } from '@galaxy-stack/orbit-common';
import {
  getCatchExceptions,
  type ArgumentMetadata,
  type PipeTransform,
  type ExecutionContext,
  type ArgumentsHost,
  type HttpArgumentsHost,
  type RpcArgumentsHost,
  type WsArgumentsHost,
  type CanActivate,
  type OrbitInterceptor,
  type NestInterceptor,
  type CallHandler,
  type ExceptionFilter,
} from '@galaxy-stack/orbit-common';

// Canonical execution contracts live in @galaxy-stack/orbit-common so filters,
// guards, interceptors and decorators imported from either package agree on
// one shape. Re-exported here for backwards compatibility with core imports.
export type {
  ArgumentMetadata,
  PipeTransform,
  ExecutionContext,
  ArgumentsHost,
  HttpArgumentsHost,
  RpcArgumentsHost,
  WsArgumentsHost,
  CanActivate,
  OrbitInterceptor,
  NestInterceptor,
  CallHandler,
  ExceptionFilter,
} from '@galaxy-stack/orbit-common';

/** Backwards-compatible alias for OrbitInterceptor. */
export type GalaxyInterceptor<T = any, R = any> = OrbitInterceptor<T, R>;

const GUARDS_KEY = 'orbit:guards';
const PIPES_KEY = 'orbit:pipes';
const INTERCEPTORS_KEY = 'orbit:interceptors';
const EXCEPTION_FILTERS_KEY = 'orbit:exception-filters';

/**
 * Immutable shared header holders for JSON responses. Response constructors
 * copy headers at construction, so reusing these across responses is safe and
 * avoids allocating a Headers/init object on every request.
 */
const JSON_HEADERS = new Headers({ 'Content-Type': 'application/json' });
const FORBIDDEN_BODY = JSON.stringify({ statusCode: 403, message: 'Forbidden' });
const INTERNAL_ERROR_BODY = JSON.stringify({ statusCode: 500, message: 'Internal Server Error' });

/**
 * Runtime implementation of the canonical ExecutionContext contract.
 * Wraps the web Request, an OrbitResponse controller (when available), the
 * controller class and the handler function.
 */
export class ExecutionContextImpl implements ExecutionContext {
  private readonly args: any[];

  constructor(
    private readonly request: Request,
    private readonly controllerClass: Type,
    private readonly handler: Function,
    private readonly response: any = null,
    args?: any[]
  ) {
    this.args = args ?? [request, response, () => {}];
  }

  getRequest<T = any>(): T {
    return this.request as T;
  }

  getResponse<T = any>(): T {
    return this.response as T;
  }

  getHandler(): Function {
    return this.handler;
  }

  getClass<T = any>(): Type<T> {
    return this.controllerClass as Type<T>;
  }

  getArgs<T extends any[] = any[]>(): T {
    return this.args as T;
  }

  getArgByIndex<T = any>(index: number): T {
    return this.args[index] as T;
  }

  getType<T extends string = string>(): T {
    return 'http' as T;
  }

  switchToHttp(): HttpArgumentsHost {
    return {
      getRequest: <T = any>() => this.request as T,
      getResponse: <T = any>() => this.response as T,
      getNext: <T = any>() => this.args[2] as T,
    };
  }

  switchToRpc(): RpcArgumentsHost {
    return {
      getData: <T = any>() => this.request as T,
      getContext: <T = any>() => this.request as T,
    };
  }

  switchToWs(): WsArgumentsHost {
    return {
      getData: <T = any>() => undefined as T,
      getClient: <T = any>() => undefined as T,
      getPattern: <T = any>() => undefined as T,
    };
  }
}

/** Tokens of global enhancer providers collected from APP_* module providers. */
export interface GlobalEnhancerTokens {
  guards: InjectionToken[];
  pipes: InjectionToken[];
  interceptors: InjectionToken[];
  filters: InjectionToken[];
}

/** Enhancer instances registered imperatively via app.useGlobal*(). */
export interface GlobalEnhancerInstances {
  guards: any[];
  pipes: any[];
  interceptors: any[];
  filters: any[];
}

/**
 * Shared registry passed by reference from OrbitApplication to the request
 * pipeline. Tokens come from APP_* providers; instances come from
 * app.useGlobalGuards()/useGlobalPipes()/useGlobalInterceptors()/useGlobalFilters().
 */
export interface GlobalEnhancerRegistry {
  tokens: GlobalEnhancerTokens;
  instances: GlobalEnhancerInstances;
}

export function createGlobalEnhancerRegistry(): GlobalEnhancerRegistry {
  return {
    tokens: { guards: [], pipes: [], interceptors: [], filters: [] },
    instances: { guards: [], pipes: [], interceptors: [], filters: [] },
  };
}

interface CachedPipelineMeta {
  guards: any[];
  pipes: any[];
  interceptors: any[];
  filters: any[];
}

export class ExecutionPipeline {
  /** Per-controller pipeline metadata, resolved once instead of per request. */
  private metaCache = new WeakMap<Type, Map<string, CachedPipelineMeta>>();
  private globalEnhancers: GlobalEnhancerRegistry;

  constructor(
    private container: Container,
    globalEnhancers: GlobalEnhancerRegistry = createGlobalEnhancerRegistry()
  ) {
    this.globalEnhancers = globalEnhancers;
  }

  private getCachedMeta(controllerClass: Type, methodName: string): CachedPipelineMeta {
    let byMethod = this.metaCache.get(controllerClass);
    if (!byMethod) {
      byMethod = new Map();
      this.metaCache.set(controllerClass, byMethod);
    }
    let meta = byMethod.get(methodName);
    if (!meta) {
      meta = {
        guards: this.getGuards(controllerClass, null, methodName),
        pipes: this.getPipes(controllerClass, null, methodName),
        interceptors: this.getInterceptors(controllerClass, null, methodName),
        filters: this.getFilters(controllerClass, null, methodName),
      };
      byMethod.set(methodName, meta);
    }
    return meta;
  }

  /** Global enhancers in execution order: APP_* tokens first, then useGlobal*(). */
  private getGlobal(kind: 'guards' | 'pipes' | 'interceptors' | 'filters'): any[] {
    const { tokens, instances } = this.globalEnhancers;
    const tokenList = tokens[kind];
    const instanceList = instances[kind];
    if (tokenList.length === 0) return instanceList;
    if (instanceList.length === 0) return tokenList;
    return [...tokenList, ...instanceList];
  }

  /** True when the handler has registered pipes (global, controller or method). */
  hasPipes(controllerClass: Type, methodName: string): boolean {
    if (this.getGlobal('pipes').length > 0) return true;
    return this.getCachedMeta(controllerClass, methodName).pipes.length > 0;
  }

  /** True when global or route-level enhancers exist for this handler. */
  hasEnhancers(controllerClass: Type, methodName: string): boolean {
    const meta = this.getCachedMeta(controllerClass, methodName);
    if (meta.guards.length > 0 || meta.interceptors.length > 0 || meta.filters.length > 0 || meta.pipes.length > 0) {
      return true;
    }
    const { tokens, instances } = this.globalEnhancers;
    return (
      tokens.guards.length + instances.guards.length > 0 ||
      tokens.interceptors.length + instances.interceptors.length > 0 ||
      tokens.filters.length + instances.filters.length > 0 ||
      tokens.pipes.length + instances.pipes.length > 0
    );
  }

  async execute(
    request: Request,
    controllerClass: Type,
    controllerInstance: any,
    handler: Function,
    methodName: string,
    handlerFn: () => Promise<any>,
    responseController?: any
  ): Promise<Response> {
    const meta = this.getCachedMeta(controllerClass, methodName);
    const globalGuards = this.getGlobal('guards');
    const globalInterceptors = this.getGlobal('interceptors');
    const globalFilters = this.getGlobal('filters');
    const globalPipes = this.getGlobal('pipes');

    // Fast path: no guards, no interceptors, no exception filters and no pipes
    // (global or local) — run the handler directly. Skips ExecutionContext
    // construction and the guard/interceptor promise chains entirely.
    if (
      globalGuards.length === 0 && globalInterceptors.length === 0 && globalFilters.length === 0 &&
      globalPipes.length === 0 &&
      meta.guards.length === 0 && meta.interceptors.length === 0 && meta.filters.length === 0 &&
      meta.pipes.length === 0
    ) {
      try {
        const result = await handlerFn();
        return this.transformToResponse(result);
      } catch (error) {
        return await this.handleException(error, null as any, [], controllerClass, methodName);
      }
    }

    const context = new ExecutionContextImpl(request, controllerClass, handler, responseController ?? null);
    const guards = [...globalGuards, ...meta.guards];
    const interceptors = [...globalInterceptors, ...meta.interceptors];
    const filters = [...globalFilters, ...meta.filters];

    try {
      const guardsPassed = await this.runGuards(guards, context);
      if (!guardsPassed) {
        return new Response(FORBIDDEN_BODY, { status: 403, headers: JSON_HEADERS });
      }

      const result = await this.runInterceptors(interceptors, context, handlerFn);
      return this.transformToResponse(result);
    } catch (error) {
      return await this.handleException(error, context, filters, controllerClass, methodName);
    }
  }

  /** Resolve an enhancer entry and flatten arrays (useValue/useFactory may return several). */
  private async resolveEnhancers(entries: any[]): Promise<any[]> {
    const resolved: any[] = [];
    for (const entry of entries) {
      const value = await this.resolveInstance(entry);
      if (Array.isArray(value)) resolved.push(...value);
      else if (value !== undefined && value !== null) resolved.push(value);
    }
    return resolved;
  }

  private async runGuards(guards: any[], context: ExecutionContext): Promise<boolean> {
    for (const guardInstance of await this.resolveEnhancers(guards)) {
      if (typeof guardInstance?.canActivate !== 'function') continue;
      const canActivate = await guardInstance.canActivate(context);
      if (!canActivate) {
        return false;
      }
    }
    return true;
  }

  private async runInterceptors(
    interceptors: any[],
    context: ExecutionContext,
    handlerFn: () => Promise<any>
  ): Promise<any> {
    const chain = (await this.resolveEnhancers(interceptors)).filter(
      (i) => typeof i?.intercept === 'function'
    );
    if (chain.length === 0) {
      return handlerFn();
    }

    const createCallHandler = (index: number): CallHandler => ({
      handle: async () => {
        if (index >= chain.length) {
          return handlerFn();
        }
        return chain[index].intercept(context, createCallHandler(index + 1));
      },
    });

    return chain[0].intercept(context, createCallHandler(1));
  }

  /**
   * Run global -> controller -> method -> inline pipes over a value.
   * Inline pipes are the ones attached directly to a parameter decorator,
   * e.g. `@Param('id', ParseIntPipe)`.
   */
  async transformWithPipes(
    value: any,
    metadata: ArgumentMetadata,
    controllerClass: Type,
    instance: any,
    methodName: string,
    inlinePipes: any[] = []
  ): Promise<any> {
    const pipes = [
      ...this.getGlobal('pipes'),
      ...this.getPipes(controllerClass, instance, methodName),
      ...inlinePipes,
    ];

    let result = value;
    let ranPipe = false;
    for (const pipeInstance of await this.resolveEnhancers(pipes)) {
      if (typeof pipeInstance?.transform !== 'function') continue;
      ranPipe = true;
      result = await pipeInstance.transform(result, metadata);
    }

    // Parameter-level schema (@Body({ schema }), @Query('q', { schema })) is
    // validated automatically when no explicit pipe was attached. Pipes that
    // were explicitly attached receive `metadata.schema` and own validation.
    if (!ranPipe && metadata.schema) {
      if (this.schemaValidationPipe === null) {
        this.schemaValidationPipe = new ValidationPipe();
      }
      result = await this.schemaValidationPipe.transform(result, metadata);
    }
    return result;
  }

  /** Lazily-created ValidationPipe used for parameter-decorator schemas. */
  private schemaValidationPipe: ValidationPipe | null = null;

  private async handleException(
    error: any,
    context: ExecutionContext,
    filters: any[],
    controllerClass: Type,
    methodName: string
  ): Promise<Response> {
    if (filters.length > 0) {
      const handled = await this.runFilters(filters, error, context);
      if (handled) return handled;
    }

    if (error instanceof HttpException) {
      const status = error.getStatus();
      return new Response(
        JSON.stringify({ statusCode: status, message: error.message }),
        { status, headers: JSON_HEADERS }
      );
    }

    console.error('Unhandled exception:', error);
    return new Response(INTERNAL_ERROR_BODY, { status: 500, headers: JSON_HEADERS });
  }

  /**
   * Try each filter in order (global -> controller -> method). Filters
   * decorated with `@Catch(...types)` only run when the thrown error is an
   * instance of one of those types; filters without `@Catch()` catch
   * everything. The first filter that produces a Response or value wins.
   */
  private async runFilters(
    filters: any[],
    error: any,
    context: ExecutionContext
  ): Promise<Response | undefined> {
    let instances: any[];
    try {
      instances = await this.resolveEnhancers(filters);
    } catch {
      instances = [];
    }

    for (const filterInstance of instances) {
      if (typeof filterInstance?.catch !== 'function') continue;

      const catchTypes = getCatchExceptions(filterInstance.constructor);
      if (!this.matchesCatchTypes(catchTypes, error)) continue;

      const result = await filterInstance.catch(error, context as ArgumentsHost);
      if (result instanceof Response) {
        return result;
      }
      if (result !== undefined) {
        return this.transformToResponse(result);
      }
    }
    return undefined;
  }

  private matchesCatchTypes(types: Type<any>[], error: any): boolean {
    // @Catch() with no arguments (or no @Catch at all) catches everything.
    if (types.length === 0) return true;
    if (error === null || error === undefined) return false;
    return types.some((type) => {
      if (typeof type !== 'function') return false;
      try {
        return error instanceof type;
      } catch {
        return false;
      }
    });
  }

  private transformToResponse(result: any): Response {
    if (result instanceof Response) {
      return result;
    }

    if (result === undefined || result === null) {
      return new Response(null, { status: 204 });
    }

    const body = JSON.stringify(result);
    return new Response(body, { status: 200, headers: JSON_HEADERS });
  }

  private getGuards(controllerClass: Type, instance: any, methodName: string): any[] {
    const classGuards = Reflect.getMetadata(GUARDS_KEY, controllerClass) || [];
    const methodGuards = Reflect.getMetadata(GUARDS_KEY, controllerClass.prototype, methodName) || [];
    return [...classGuards, ...methodGuards];
  }

  private getPipes(controllerClass: Type, instance: any, methodName: string): any[] {
    const classPipes = Reflect.getMetadata(PIPES_KEY, controllerClass) || [];
    const methodPipes = Reflect.getMetadata(PIPES_KEY, controllerClass.prototype, methodName) || [];
    return [...classPipes, ...methodPipes];
  }

  private getInterceptors(controllerClass: Type, instance: any, methodName: string): any[] {
    const classInterceptors = Reflect.getMetadata(INTERCEPTORS_KEY, controllerClass) || [];
    const methodInterceptors = Reflect.getMetadata(INTERCEPTORS_KEY, controllerClass.prototype, methodName) || [];
    return [...classInterceptors, ...methodInterceptors];
  }

  private getFilters(controllerClass: Type, instance: any, methodName: string): any[] {
    const classFilters = Reflect.getMetadata(EXCEPTION_FILTERS_KEY, controllerClass) || [];
    const methodFilters = Reflect.getMetadata(EXCEPTION_FILTERS_KEY, controllerClass.prototype, methodName) || [];
    return [...classFilters, ...methodFilters];
  }

  /**
   * Resolve an enhancer (class or instance). Classes registered in the
   * container are resolved through DI (so guards/interceptors/filters/pipes
   * can inject services); otherwise a plain instance is created.
   */
  async resolveInstance(target: any): Promise<any> {
    if (target === null || target === undefined) {
      return target;
    }

    if (typeof target === 'function') {
      if (this.container.has(target)) {
        return await this.container.resolve(target);
      }
      try {
        // Auto-registers @Injectable classes resolved on demand.
        return await this.container.resolve(target);
      } catch {
        try {
          return new target();
        } catch {
          return target;
        }
      }
    }

    // String/symbol tokens (e.g. APP_GUARD, APP_PIPE, REQUEST) resolve from the container.
    if (typeof target === 'string' || typeof target === 'symbol') {
      if (this.container.has(target)) {
        return await this.container.resolve(target);
      }
      return undefined;
    }

    return target;
  }
}
