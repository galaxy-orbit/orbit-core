import 'reflect-metadata';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import type { Provider } from '../interfaces/provider.interface';
import { getProviderToken } from '../interfaces/provider.interface';
import { isForwardReference, type ModuleExport } from '../interfaces/module.interface';
import type { CompiledModule } from './module-scanner';

/**
 * Normalize one entry of @Module({ exports }) into an export token.
 *
 * Supported shapes (NestJS-compatible):
 *  - provider token (class / string / symbol)
 *  - provider object ({ provide: TOKEN, ... }) -> its provide token
 *  - module class (re-exports the module's exported providers)
 *  - dynamic module object ({ module: ModuleClass, ... }) -> its module class
 *  - forward reference (forwardRef(() => OtherModule | OtherProvider)) -> unwrapped
 */
export function normalizeExportEntry(entry: any): any {
  if (isForwardReference(entry)) {
    return normalizeExportEntry(entry.forwardRef());
  }
  if (typeof entry === 'function' || typeof entry === 'string' || typeof entry === 'symbol') {
    return entry;
  }
  if (entry && typeof entry === 'object') {
    if ('provide' in entry) return entry.provide;
    if ('module' in entry) return entry.module;
  }
  return entry;
}

/** Normalize an entire exports array from module metadata. */
export function normalizeExports(exports: ModuleExport[] | undefined): InjectionToken[] {
  return (exports || []).map((entry) => normalizeExportEntry(entry));
}

/**
 * All providers exported by a compiled module, transitively.
 *
 * A module exposes:
 *  - its own providers whose token appears in module.exports;
 *  - providers exported by its imports whose token appears in module.exports;
 *  - every provider exported by an imported module whose class (or dynamic
 *    module object, already normalized to its class) appears in module.exports
 *    -- NestJS module re-exports (@Module({ exports: [OtherModule] })).
 *
 * Cycles (forwardRef) are guarded per recursion path so diamond imports never
 * lose providers: each branch tracks its own visited set.
 */
export function collectModuleExportedProviders(
  module: CompiledModule,
  seen: Set<CompiledModule> = new Set(),
): Map<InjectionToken, Provider> {
  const result = new Map<InjectionToken, Provider>();
  if (seen.has(module)) return result;
  seen.add(module);

  for (const provider of module.providers) {
    const token = getProviderToken(provider);
    if (module.exports.includes(token)) {
      result.set(token, provider);
    }
  }

  for (const imported of module.imports) {
    // exports: [ImportedModule] re-exports everything the imported module exports.
    const reexportsWholeModule = module.exports.some((exp) => exp === imported.metatype);
    // Copy the path-local visited set per branch so diamond imports are
    // still traversed through each sibling path.
    const branchSeen = new Set(seen);
    const importedExports = collectModuleExportedProviders(imported, branchSeen);
    for (const [token, provider] of importedExports) {
      if (reexportsWholeModule || module.exports.includes(token)) {
        result.set(token, provider);
      }
    }
  }

  return result;
}

/** Tokens exported by a compiled module (transitively), including module re-exports. */
export function collectModuleExportedTokens(module: CompiledModule): InjectionToken[] {
  return [...collectModuleExportedProviders(module).keys()];
}

/**
 * Providers visible to a module that imports the given compiled modules:
 * everything they export (own exports, re-exported tokens, re-exported modules).
 */
export function collectImportedVisibleProviders(imports: CompiledModule[]): Provider[] {
  const result = new Map<InjectionToken, Provider>();
  for (const imported of imports) {
    for (const [token, provider] of collectModuleExportedProviders(imported)) {
      result.set(token, provider);
    }
  }
  return [...result.values()];
}

/** Find compiled imported modules (depth-first) whose metatype matches the given class. */
export function findImportedModulesByType(module: CompiledModule, type: Type): CompiledModule[] {
  const matches: CompiledModule[] = [];
  const visited = new Set<CompiledModule>();
  const visit = (current: CompiledModule) => {
    if (visited.has(current)) return;
    visited.add(current);
    if (current.metatype === type) {
      matches.push(current);
      return;
    }
    for (const imported of current.imports) visit(imported);
  };
  for (const imported of module.imports) visit(imported);
  return matches;
}
