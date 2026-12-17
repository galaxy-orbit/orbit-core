import 'reflect-metadata';
import { METADATA_KEYS } from '../metadata/constants';

export interface ControllerOptions {
  /** Route prefix, e.g. `'users'` or `'api/users'`. */
  path?: string;
  /** Required Host header (exact match or `*.example.com` wildcard). */
  host?: string | string[];
}

/**
 * Mark a class as a controller. Accepts either a string prefix
 * (`@Controller('users')`) or an options object (`@Controller({ path: 'users', host: 'admin.example.com' })`).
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
  };
}
