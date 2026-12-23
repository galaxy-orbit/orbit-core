import type { Type, InjectionToken } from './type.interface';
import type { Provider } from './provider.interface';

/**
 * A module import may be:
 * - a module class (`Type`)
 * - a `DynamicModule` object
 * - a `ForwardReference` (created by `forwardRef()`)
 * - a lazy resolver: `() => Type | DynamicModule`
 */
export type ModuleImport = Type | DynamicModule | ForwardReference | (() => Type | DynamicModule);

/** An entry of `@Module({ exports })`: a token, provider, module class, dynamic module or forwardRef. */
export type ModuleExport = InjectionToken | Provider | DynamicModule | ForwardReference;

export interface ModuleMetadata {
  imports?: ModuleImport[];
  controllers?: Type[];
  providers?: Provider[];
  exports?: ModuleExport[];
  global?: boolean;
}

export interface DynamicModule extends ModuleMetadata {
  module: Type;
  global?: boolean;
}

export interface ForwardReference<T = any> {
  forwardRef: () => T;
}

export function forwardRef<T>(fn: () => T): ForwardReference<T> {
  return { forwardRef: fn };
}

export function isForwardReference<T>(ref: any): ref is ForwardReference<T> {
  return !!ref && typeof ref === 'object' && 'forwardRef' in ref;
}
