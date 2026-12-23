import 'reflect-metadata';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import type { Provider } from '../interfaces/provider.interface';
import {
  isClassProvider,
  isExistingProvider,
  isFactoryProvider,
  isValueProvider,
  getProviderToken,
} from '../interfaces/provider.interface';
import { METADATA_KEYS } from '../metadata/constants';
import { Reflector } from '../metadata/reflection';
import { REQUEST, APP_GUARD, APP_PIPE, APP_INTERCEPTOR, APP_FILTER } from '@galaxy-stack/orbit-common';
import { Container } from '../container/container';
import type { CompiledModule } from './module-scanner';
import { collectModuleExportedProviders } from './module-exports';
import { isForwardReference } from '../interfaces/module.interface';

/** One dependency that crosses a module boundary without being visible. */
export interface ModuleBoundaryViolation {
  /** Module instance that declares the consumer. */
  module: Type;
  /** Kind of consumer: provider, controller or the module class itself. */
  consumerKind: 'provider' | 'controller' | 'module';
  /** Token of the consumer (provider token or controller class). */
  consumer: InjectionToken;
  /** Token the consumer tried to inject. */
  dependency: InjectionToken;
  /** Human-readable explanation with the allowed ways to fix it. */
  message: string;
}

/**
 * Thrown by `OrbitFactory.create(AppModule, { strictModuleBoundaries: true })`
 * when a provider/controller depends on a token that is not visible from its
 * module. Aggregates every violation so one bootstrap run reports them all.
 */
export class ModuleBoundaryError extends Error {
  readonly violations: ModuleBoundaryViolation[];

  constructor(violations: ModuleBoundaryViolation[]) {
    super(ModuleBoundaryError.format(violations));
    this.name = 'ModuleBoundaryError';
    this.violations = violations;
  }

  static format(violations: ModuleBoundaryViolation[]): string {
    const lines = violations.map((v) => `  - ${v.message}`);
    return [
      `Module boundary violation${violations.length === 1 ? '' : 's'} detected (${violations.length}):`,
      ...lines,
      'Fix: declare the provider in the same module, import a module that exports it, or mark its module @Global().',
    ].join('\n');
  }
}

function tokenName(token: InjectionToken): string {
  if (typeof token === 'string') return token;
  if (typeof token === 'symbol') return token.toString();
  if (typeof token === 'function') return token.name || 'Anonymous';
  return String(token);
}

interface DependencyRef {
  token: InjectionToken;
  optional: boolean;
}

/** Unwrap forwardRef(() => Target) to its target token (no-op otherwise). */
function unwrapForwardRefToken(token: any): any {
  return isForwardReference(token) ? token.forwardRef() : token;
}

/**
 * Constructor and property dependencies of a class (used for providers,
 * controllers and module classes). Property injection dependencies declared
 * with `@Inject()` on a class field are included.
 */
function classDependencies(target: Type): DependencyRef[] {
  if (typeof target !== 'function') return [];
  const paramTypes = Reflector.getConstructorParams(target);
  const optionalIndices = Reflect.getMetadata(METADATA_KEYS.OPTIONAL, target) as number[] | undefined;
  const deps: DependencyRef[] = [];

  for (let i = 0; i < paramTypes.length; i++) {
    const injected = Reflector.getInjectionToken(target, i);
    const token = unwrapForwardRefToken(injected || paramTypes[i]);
    if (!token || token === Object) continue;
    deps.push({ token, optional: Array.isArray(optionalIndices) && optionalIndices.includes(i) });
  }

  const propertyDeps: { key: string | symbol; token: any }[] =
    Reflect.getMetadata(METADATA_KEYS.PROPERTY_DEPS, target) || [];
  const optionalProperties: (string | symbol)[] =
    Reflect.getMetadata(METADATA_KEYS.OPTIONAL_PROPERTIES, target) || [];
  for (const prop of propertyDeps) {
    const token = unwrapForwardRefToken(prop.token);
    if (!token || token === Object) continue;
    deps.push({ token, optional: optionalProperties.includes(prop.key) });
  }
  return deps;
}

/** Dependencies a provider declaration needs in order to be constructed. */
function providerDependencies(provider: Provider): DependencyRef[] {
  if (typeof provider === 'function') {
    return classDependencies(provider);
  }
  if (isFactoryProvider(provider)) {
    return (provider.inject || []).map((token) => ({
      token: unwrapForwardRefToken(token),
      optional: false,
    }));
  }
  if (isExistingProvider(provider)) {
    return [{ token: unwrapForwardRefToken(provider.useExisting), optional: false }];
  }
  if (isClassProvider(provider)) {
    return classDependencies(provider.useClass);
  }
  if (isValueProvider(provider)) {
    return [];
  }
  return [];
}

/**
 * Tokens a module makes visible to modules that import it: its own exported
 * providers, anything it re-exports from its imports, and everything exported
 * by modules listed in its `exports` (NestJS module re-exports). Mirrors
 * `ModuleCompiler.collectExportedProviders`.
 */
function exportedTokensOf(module: CompiledModule): InjectionToken[] {
  // Shares the exact traversal used at registration time so a provider that
  // is registered for an importer (re-exported module included) is never
  // reported as a boundary violation.
  return [...collectModuleExportedProviders(module).keys()];
}

/** Tokens a module may inject from its imports (non-transitive unless re-exported). */
function importedVisibleTokens(module: CompiledModule): Set<InjectionToken> {
  const visible = new Set<InjectionToken>();
  for (const imported of module.imports) {
    for (const token of exportedTokensOf(imported)) visible.add(token);
  }
  return visible;
}

/**
 * Framework tokens that are always resolvable regardless of module boundaries:
 * the request token, the container itself, and the global enhancer aliases.
 */
const FRAMEWORK_TOKENS: InjectionToken[] = [
  REQUEST,
  APP_GUARD,
  APP_PIPE,
  APP_INTERCEPTOR,
  APP_FILTER,
];

/**
 * Validate module encapsulation across a compiled module tree.
 *
 * Enabled with `OrbitFactory.create(root, { strictModuleBoundaries: true })`
 * or `new ModuleCompiler(container, scanner, { strictModuleBoundaries: true })`.
 * A consumer in module M may inject a token only when it is:
 *  - declared by M (providers/controllers), or
 *  - exported by a module M directly imports (or re-exported through the chain), or
 *  - provided by a global module (`global: true` / `@Global()`), or
 *  - a framework token (`REQUEST`, `Container`, `APP_*`).
 *
 * Optional dependencies are exempt: they are allowed to resolve to undefined.
 */
export function validateModuleBoundaries(
  root: CompiledModule,
  allModules: CompiledModule[] = [root],
  globalModules: ReadonlySet<CompiledModule> = new Set(),
): void {
  const modules = allModules.length > 0 ? allModules : [root];

  // Every provider declared by a global module is globally visible (matching
  // Orbit's runtime registration of global providers).
  const globalTokens = new Set<InjectionToken>();
  for (const module of modules) {
    if (!globalModules.has(module)) continue;
    for (const provider of module.providers) {
      globalTokens.add(getProviderToken(provider));
    }
  }

  const frameworkTokens = new Set<InjectionToken>(FRAMEWORK_TOKENS);
  frameworkTokens.add(Container);
  frameworkTokens.add('Container');

  const violations: ModuleBoundaryViolation[] = [];
  const reported = new Set<string>();

  const report = (
    module: CompiledModule,
    consumerKind: ModuleBoundaryViolation['consumerKind'],
    consumer: InjectionToken,
    dependency: InjectionToken,
  ) => {
    const key = `${tokenName(consumer)}->${tokenName(dependency)}@${module.metatype.name}`;
    if (reported.has(key)) return;
    reported.add(key);

    const consumerLabel = consumerKind === 'controller'
      ? `controller "${tokenName(consumer)}"`
      : consumerKind === 'module'
        ? `module "${module.metatype.name}"`
        : `provider "${tokenName(consumer)}"`;
    violations.push({
      module: module.metatype,
      consumerKind,
      consumer,
      dependency,
      message:
        `${module.metatype.name}: ${consumerLabel} depends on "${tokenName(dependency)}", ` +
        `which is not declared in this module, exported by its imports, or provided by a global module.`,
    });
  };

  for (const module of modules) {
    const allowed = new Set<InjectionToken>();

    for (const provider of module.providers) {
      allowed.add(getProviderToken(provider));
    }
    for (const controller of module.controllers) {
      allowed.add(controller);
    }
    for (const token of importedVisibleTokens(module)) allowed.add(token);
    for (const token of globalTokens) allowed.add(token);
    for (const token of frameworkTokens) allowed.add(token);
    // Module classes themselves are registered by the compiler and may be
    // injected for lifecycle/configuration access.
    for (const other of modules) allowed.add(other.metatype);

    const checkDependencies = (
      consumerKind: ModuleBoundaryViolation['consumerKind'],
      consumer: InjectionToken,
      deps: DependencyRef[],
    ) => {
      for (const dep of deps) {
        if (dep.optional) continue;
        if (allowed.has(dep.token)) continue;
        report(module, consumerKind, consumer, dep.token);
      }
    };

    for (const provider of module.providers) {
      checkDependencies('provider', getProviderToken(provider), providerDependencies(provider));
    }

    for (const controller of module.controllers) {
      checkDependencies('controller', controller, classDependencies(controller));
    }

    // Module class constructor (when it declares dependencies, e.g. dynamic
    // module config classes resolved by the compiler).
    checkDependencies('module', module.metatype, classDependencies(module.metatype));
  }

  if (violations.length > 0) {
    throw new ModuleBoundaryError(violations);
  }
}
