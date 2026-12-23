import 'reflect-metadata';
import { METADATA_KEYS } from '../metadata/constants';
import type { InjectionToken } from '../interfaces/type.interface';
import type { ForwardReference } from '../interfaces/module.interface';

/** A property dependency recorded by `@Inject()` on a class field. */
export interface PropertyDependency {
  key: string | symbol;
  token: InjectionToken | ForwardReference;
}

/**
 * Inject an explicit token into a constructor parameter or a class property.
 *
 * Constructor parameter form: `@Inject('TOKEN')` / `@Inject(forwardRef(() => B))`.
 * Property form: `@Inject(forwardRef(() => B)) b!: B;` — the container assigns the
 * resolved value after construction (supports cyclic providers).
 */
export function Inject(token?: InjectionToken | ForwardReference): PropertyDecorator & ParameterDecorator {
  return ((target: Object, propertyKey: string | symbol | undefined, parameterIndex?: number) => {
    if (parameterIndex === undefined) {
      // Property injection: metadata is stored on the class constructor.
      const ctor = (target as any).constructor;
      const resolvedToken = token !== undefined
        ? token
        : (propertyKey !== undefined ? Reflect.getMetadata('design:type', target, propertyKey) : undefined);
      const existing: PropertyDependency[] = Reflect.getMetadata(METADATA_KEYS.PROPERTY_DEPS, ctor) || [];
      existing.push({ key: propertyKey as string | symbol, token: resolvedToken });
      Reflect.defineMetadata(METADATA_KEYS.PROPERTY_DEPS, existing, ctor);
      return;
    }
    const existingTokens = Reflect.getMetadata(METADATA_KEYS.INJECT_TOKEN, target) || {};
    existingTokens[parameterIndex] = token;
    Reflect.defineMetadata(METADATA_KEYS.INJECT_TOKEN, existingTokens, target);
  }) as PropertyDecorator & ParameterDecorator;
}

/**
 * Mark a constructor parameter or class property as optional. Optional
 * dependencies that cannot be resolved are injected as `undefined`.
 */
export function Optional(): PropertyDecorator & ParameterDecorator {
  return ((target: Object, propertyKey: string | symbol | undefined, parameterIndex?: number) => {
    if (parameterIndex === undefined) {
      const ctor = (target as any).constructor;
      const existingOptional: (string | symbol)[] =
        Reflect.getMetadata(METADATA_KEYS.OPTIONAL_PROPERTIES, ctor) || [];
      existingOptional.push(propertyKey as string | symbol);
      Reflect.defineMetadata(METADATA_KEYS.OPTIONAL_PROPERTIES, existingOptional, ctor);
      return;
    }
    const existingOptional = Reflect.getMetadata(METADATA_KEYS.OPTIONAL, target) || [];
    existingOptional.push(parameterIndex);
    Reflect.defineMetadata(METADATA_KEYS.OPTIONAL, existingOptional, target);
  }) as PropertyDecorator & ParameterDecorator;
}
