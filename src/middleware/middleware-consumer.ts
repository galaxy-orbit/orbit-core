import 'reflect-metadata';
import type { Type } from '../interfaces/type.interface';
import { METADATA_KEYS } from '../metadata/constants';
import { RequestMethod } from '@galaxy-stack/orbit-common';
import type { Middleware } from './middleware.interface';
import type { RouteInfo, RouteInfoOrController } from '@galaxy-stack/orbit-common';

export type { RouteInfo, RouteInfoOrController, NestMiddleware, NestModule as CommonNestModule } from '@galaxy-stack/orbit-common';

export interface MiddlewareConfigProxy {
  forRoutes(...routes: RouteInfoOrController[]): MiddlewareConsumer;
  exclude(...routes: RouteInfoOrController[]): MiddlewareConfigProxy;
}

export interface MiddlewareConsumer {
  apply(...middlewares: Middleware[]): MiddlewareConfigProxy;
}

export interface MiddlewareConfiguration {
  middlewares: Middleware[];
  forRoutes: RouteInfo[];
  excludeRoutes: RouteInfo[];
}

function normalizeMethodValue(value: unknown): string | string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map(v => String(v).toUpperCase());
  return String(value).toUpperCase();
}

/**
 * Normalize a middleware route path so it always starts with `/`.
 * - `'users'` -> `'/users'`
 * - `'users/me'` -> `'/users/me'`
 * - `'users/*'` -> `'/users/*'`
 * - `'/'` -> `'/'`
 * - `'*'` -> `'/*'` (still matches everything via wildcard matching)
 */
function normalizePath(path: unknown): string {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (raw === '') return '/';
  return raw.startsWith('/') ? raw : '/' + raw;
}

export class MiddlewareConfigProxyImpl implements MiddlewareConfigProxy {
  private excludePatterns: RouteInfo[] = [];

  constructor(
    private readonly consumer: MiddlewareConsumerImpl,
    private readonly middlewares: Middleware[]
  ) {}

  exclude(...routes: RouteInfoOrController[]): MiddlewareConfigProxy {
    this.excludePatterns.push(...this.normalizeRoutes(routes));
    return this;
  }

  forRoutes(...routes: RouteInfoOrController[]): MiddlewareConsumer {
    const config: MiddlewareConfiguration = {
      middlewares: this.middlewares,
      forRoutes: this.normalizeRoutes(routes),
      excludeRoutes: this.excludePatterns,
    };
    this.consumer.addConfiguration(config);
    return this.consumer;
  }

  private normalizeRoutes(routes: RouteInfoOrController[]): RouteInfo[] {
    const result: RouteInfo[] = [];

    for (const route of routes) {
      if (typeof route === 'string') {
        result.push({ path: normalizePath(route) });
      } else if (typeof route === 'function') {
        // Controller class: use its @Controller() route prefix.
        const controllerPath = Reflect.getMetadata(METADATA_KEYS.CONTROLLER, route);
        const path = typeof controllerPath === 'string'
          ? controllerPath
          : (controllerPath && typeof controllerPath === 'object' && typeof controllerPath.path === 'string'
            ? controllerPath.path
            : '');
        if (path) {
          result.push({ path: normalizePath(path) });
        } else {
          // No prefix on the controller: match every route handled by it by
          // matching its decorated paths individually.
          const prototype = (route as any).prototype;
          const methods = prototype ? Object.getOwnPropertyNames(prototype).filter(n => n !== 'constructor') : [];
          const paths = methods
            .map(name => Reflect.getMetadata(METADATA_KEYS.ROUTE_PATH, prototype, name))
            .filter((p): p is string => typeof p === 'string');
          if (paths.length > 0) {
            for (const p of paths) result.push({ path: normalizePath(p) });
          } else {
            // No prefix and no decorated routes: match every path.
            result.push({ path: '*' });
          }
        }
      } else if (Array.isArray(route)) {
        result.push(...this.normalizeRoutes(route));
      } else if (route && typeof route === 'object') {
        const method = normalizeMethodValue((route as RouteInfo).method);
        result.push({
          path: normalizePath((route as RouteInfo).path),
          ...(method !== undefined ? { method } : {}),
        });
      }
    }

    return result;
  }
}

export class MiddlewareConsumerImpl implements MiddlewareConsumer {
  private configurations: MiddlewareConfiguration[] = [];

  apply(...middlewares: Middleware[]): MiddlewareConfigProxy {
    return new MiddlewareConfigProxyImpl(this, middlewares);
  }

  addConfiguration(config: MiddlewareConfiguration): void {
    this.configurations.push(config);
  }

  getConfigurations(): MiddlewareConfiguration[] {
    return this.configurations;
  }
}

export interface NestModule {
  configure(consumer: MiddlewareConsumer): void | Promise<void>;
}

export function hasConfigureMethod(module: any): module is NestModule {
  return module && typeof module.configure === 'function';
}

export { RequestMethod };
