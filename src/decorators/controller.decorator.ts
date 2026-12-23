import 'reflect-metadata';
import { VERSION_METADATA, type VersionValue } from '@galaxy-stack/orbit-common';
import { METADATA_KEYS } from '../metadata/constants';

export interface ControllerOptions {
  /** Route prefix, e.g. `'users'` or `'api/users'`. */
  path?: string;
  /** Required Host header (exact match or `*.example.com` wildcard). */
  /** Host pattern(s): exact (`admin.example.com`), `:sub.example.com` or `*.example.com`. */
  host?: string | string[];
  /**
   * API version(s) handled by every route in this controller. A handler-level
   * `@Version()` overrides it. Requires `app.enableVersioning()`.
   */
  version?: VersionValue;
}

/**
 * Mark a class as a controller. Accepts either a string prefix
 * (`@Controller('users')`) or an options object (`@Controller({ path: 'users', host: 'admin.example.com', version: '1' })`).
 */
export function Controller(prefixOrOptions: string | ControllerOptions = ''): ClassDecorator {
  return (target: Function) => {
    const options: ControllerOptions = typeof prefixOrOptions === 'string'
      ? { path: prefixOrOptions }
      : prefixOrOptions || {};

    Reflect.defineMetadata(METADATA_KEYS.INJECTABLE, true, target);
    Reflect.defineMetadata(METADATA_KEYS.CONTROLLER, options.path ?? '', target);
    if (options.host !== undefined) {
      Reflect.defineMetadata(METADATA_KEYS.CONTROLLER_HOST, options.host, target);
    }
    if (options.version !== undefined) {
      Reflect.defineMetadata(VERSION_METADATA, options.version, target);
    }
  };
}
