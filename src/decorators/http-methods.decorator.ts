import 'reflect-metadata';
import { METADATA_KEYS } from '../metadata/constants';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ALL';

/**
 * Route options object accepted by method decorators (NestJS v12 style for
 * `host`, extended by Orbit to also carry `path`).
 */
export interface RouteOptions {
  /** Route path; defaults to `''` (controller root). */
  path?: string;
  /** Host pattern(s) restricting this route: exact, `:param.suffix` or `*.suffix`. */
  host?: string | string[];
}

function createRouteDecorator(method: HttpMethod) {
  return (pathOrOptions: string | RouteOptions = ''): MethodDecorator => {
    return (target: Object, propertyKey: string | symbol, descriptor: PropertyDescriptor) => {
      const options: RouteOptions = typeof pathOrOptions === 'string'
        ? { path: pathOrOptions }
        : (pathOrOptions || {});
      Reflect.defineMetadata(METADATA_KEYS.ROUTE_PATH, options.path ?? '', target, propertyKey);
      Reflect.defineMetadata(METADATA_KEYS.ROUTE_METHOD, method, target, propertyKey);
      if (options.host !== undefined) {
        Reflect.defineMetadata(METADATA_KEYS.ROUTE_HOST, options.host, target, propertyKey);
      } else {
        // A re-decorated method must not keep a stale host from an earlier metadata write.
        Reflect.deleteMetadata(METADATA_KEYS.ROUTE_HOST, target, propertyKey);
      }
      return descriptor;
    };
  };
}

export const Get = createRouteDecorator('GET');
export const Post = createRouteDecorator('POST');
export const Put = createRouteDecorator('PUT');
export const Patch = createRouteDecorator('PATCH');
export const Delete = createRouteDecorator('DELETE');
export const Head = createRouteDecorator('HEAD');
export const Options = createRouteDecorator('OPTIONS');
export const All = createRouteDecorator('ALL');
