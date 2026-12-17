import 'reflect-metadata';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import type { Provider } from '../interfaces/provider.interface';
import type { ModuleMetadata, DynamicModule, ModuleImport } from '../interfaces/module.interface';
import { isForwardReference } from '../interfaces/module.interface';
import { METADATA_KEYS } from '../metadata/constants';
import { Container } from '../container/container';
import { APP_GUARD, APP_PIPE, APP_INTERCEPTOR, APP_FILTER, isAppEnhancerToken } from '@galaxy-stack/orbit-common';
import { 
  MiddlewareConsumerImpl, 
  hasConfigureMethod,
  type MiddlewareConfiguration 
} from '../middleware/middleware-consumer';

export interface CompiledModule {
  metatype: Type;
  imports: CompiledModule[];
  controllers: Type[];
  providers: Provider[];
  exports: InjectionToken[];
}

export class ModuleScanner {
  private compiledModules = new Map<Type, CompiledModule>();
  private globalProviders: Provider[] = [];

  async scan(rootModule: Type | DynamicModule): Promise<CompiledModule> {
    return this.scanModule(rootModule);
  }

  private async scanModule(module: Type | DynamicModule): Promise<CompiledModule> {
    const metatype = this.getModuleType(module);
    
    if (this.compiledModules.has(metatype)) {
      return this.compiledModules.get(metatype)!;
    }

    const metadata = this.getModuleMetadata(module);
    const imports = await this.scanImports(metadata.imports || []);
    
    const compiled: CompiledModule = {
      metatype,
      imports,
      controllers: metadata.controllers || [],
      providers: [...(metadata.providers || [])],
      exports: this.resolveExports(metadata.exports || []),
    };

    // A module is global when its dynamic-module object sets `global: true` OR
    // when it is decorated with `@Global()` / `@Module({ global: true })`.
    if (metadata.global) {
      this.globalProviders.push(...compiled.providers);
    }

    this.compiledModules.set(metatype, compiled);
    return compiled;
  }

  private async scanImports(imports: ModuleImport[]): Promise<CompiledModule[]> {
    const result: CompiledModule[] = [];
    
    for (const importItem of imports) {
      const resolved = isForwardReference(importItem) 
        ? (importItem as any).forwardRef() 
        : typeof importItem === 'function' && !this.isModule(importItem)
          ? (importItem as () => Type | DynamicModule)()
          : importItem;
      
      const compiled = await this.scanModule(resolved as Type | DynamicModule);
      result.push(compiled);
    }
    
    return result;
  }

  private getModuleType(module: Type | DynamicModule): Type {
    return this.isDynamicModule(module) ? module.module : module;
  }

  private getModuleMetadata(module: Type | DynamicModule): ModuleMetadata {
    const metatype = this.getModuleType(module);
    const decoratorGlobal = Reflect.getMetadata(METADATA_KEYS.MODULE_GLOBAL, metatype) === true;

    if (this.isDynamicModule(module)) {
      return {
        imports: module.imports,
        controllers: module.controllers,
        providers: module.providers,
        exports: module.exports,
        global: module.global ?? decoratorGlobal,
      };
    }

    return {
      imports: Reflect.getMetadata(METADATA_KEYS.MODULE_IMPORTS, module) || [],
      controllers: Reflect.getMetadata(METADATA_KEYS.MODULE_CONTROLLERS, module) || [],
      providers: Reflect.getMetadata(METADATA_KEYS.MODULE_PROVIDERS, module) || [],
      exports: Reflect.getMetadata(METADATA_KEYS.MODULE_EXPORTS, module) || [],
      global: decoratorGlobal,
    };
  }

  private resolveExports(exports: (InjectionToken | Provider)[]): InjectionToken[] {
    return exports.map(exp => {
      if (typeof exp === 'function') return exp;
      if (typeof exp === 'string' || typeof exp === 'symbol') return exp;
      if ('provide' in exp) return exp.provide;
      return exp;
    });
  }

  private isDynamicModule(module: any): module is DynamicModule {
    return module && typeof module === 'object' && 'module' in module;
  }

  private isModule(target: any): boolean {
    return Reflect.hasMetadata(METADATA_KEYS.MODULE, target);
  }

  getGlobalProviders(): Provider[] {
    return this.globalProviders;
  }

  getAllModules(): CompiledModule[] {
    return Array.from(this.compiledModules.values());
  }

  /**
   * Collect every `APP_GUARD` / `APP_PIPE` / `APP_INTERCEPTOR` / `APP_FILTER`
   * provider across the compiled module tree, in deterministic pre-order
   * (root module first, then its imports depth-first).
   *
   * Any provider shape is supported: `useClass`, `useValue`, `useFactory` and
   * `useExisting`. A single provider may also resolve to an array of enhancer
   * instances (handled by the pipeline when it resolves each entry).
   */
  collectAppEnhancers(root: CompiledModule): AppEnhancerProviders {
    const result: AppEnhancerProviders = { guards: [], pipes: [], interceptors: [], filters: [] };
    const visited = new Set<Type>();

    const visit = (module: CompiledModule) => {
      if (visited.has(module.metatype)) return;
      visited.add(module.metatype);

      for (const provider of module.providers) {
        const token = getProviderTokenOf(provider);
        switch (token) {
          case APP_GUARD: result.guards.push(provider); break;
          case APP_PIPE: result.pipes.push(provider); break;
          case APP_INTERCEPTOR: result.interceptors.push(provider); break;
          case APP_FILTER: result.filters.push(provider); break;
        }
      }

      for (const imported of module.imports) visit(imported);
    };

    visit(root);
    return result;
  }
}

export interface AppEnhancerProviders {
  guards: Provider[];
  pipes: Provider[];
  interceptors: Provider[];
  filters: Provider[];
}

export interface AppEnhancerTokens {
  guards: InjectionToken[];
  pipes: InjectionToken[];
  interceptors: InjectionToken[];
  filters: InjectionToken[];
}

function getProviderTokenOf(provider: Provider): InjectionToken | undefined {
  if (typeof provider === 'function') return provider;
  if (provider && typeof provider === 'object' && 'provide' in provider) {
    return (provider as any).provide;
  }
  return undefined;
}

export { isAppEnhancerToken };

export class ModuleCompiler {
  private compiledModuleTypes = new Set<Type>();
  private middlewareConfigurations = new Map<Type, MiddlewareConfiguration[]>();

  constructor(
    private container: Container,
    private scanner: ModuleScanner
  ) {}

  private rootCompiled: CompiledModule | null = null;

  async compile(rootModule: Type | DynamicModule): Promise<void> {
    const compiled = await this.scanner.scan(rootModule);
    this.rootCompiled = compiled;
    
    const globalProviders = this.scanner.getGlobalProviders();
    this.container.registerMany(globalProviders);

    // Register APP_* providers under unique internal tokens so multiple
    // modules can contribute global enhancers without colliding on APP_*.
    const enhancerProviders = this.scanner.collectAppEnhancers(compiled);
    this.appEnhancerTokens = this.registerAppEnhancers(enhancerProviders);

    await this.compileModuleRecursive(compiled);
    
    await this.configureMiddlewares();
  }

  private appEnhancerTokens: AppEnhancerTokens = { guards: [], pipes: [], interceptors: [], filters: [] };

  /**
   * Unique container tokens for global enhancer providers collected from
   * APP_* module providers. Each APP_* provider gets its own internal token so
   * several modules can register multiple global guards/pipes/interceptors/
   * filters without colliding on the shared APP_* token.
   */
  getAppEnhancerProviders(): AppEnhancerTokens {
    return this.appEnhancerTokens;
  }

  private registerAppEnhancers(enhancers: AppEnhancerProviders): AppEnhancerTokens {
    const tokens: AppEnhancerTokens = { guards: [], pipes: [], interceptors: [], filters: [] };
    const kinds: (keyof AppEnhancerProviders)[] = ['guards', 'pipes', 'interceptors', 'filters'];
    const prefixes: Record<keyof AppEnhancerProviders, string> = {
      guards: APP_GUARD,
      pipes: APP_PIPE,
      interceptors: APP_INTERCEPTOR,
      filters: APP_FILTER,
    };

    for (const kind of kinds) {
      for (const provider of enhancers[kind]) {
        const uniqueToken = `${prefixes[kind]}#${tokens[kind].length}`;
        let normalized: Provider;
        if (typeof provider === 'function') {
          normalized = { provide: uniqueToken, useClass: provider };
        } else {
          const p = provider as any;
          if (p.useExisting !== undefined) {
            // Re-point useExisting at the unique token wrapper so multiple
            // aliases can share one underlying enhancer instance.
            normalized = { provide: uniqueToken, useExisting: p.useExisting } as Provider;
          } else {
            normalized = { ...p, provide: uniqueToken } as Provider;
          }
        }
        this.container.register(normalized);
        // Keep the canonical APP_* token resolvable for the app-level API too.
        if (!this.container.has(prefixes[kind])) {
          this.container.register({ provide: prefixes[kind], useExisting: uniqueToken } as Provider);
        }
        tokens[kind].push(uniqueToken);
      }
    }
    return tokens;
  }

  getMiddlewareConfigurations(): Map<Type, MiddlewareConfiguration[]> {
    return this.middlewareConfigurations;
  }

  private async configureMiddlewares(): Promise<void> {
    for (const moduleType of this.compiledModuleTypes) {
      try {
        const moduleInstance = await this.container.resolve(moduleType);
        
        if (hasConfigureMethod(moduleInstance)) {
          const consumer = new MiddlewareConsumerImpl();
          await moduleInstance.configure(consumer);
          const configs = consumer.getConfigurations();
          if (configs.length > 0) {
            this.middlewareConfigurations.set(moduleType, configs);
          }
        }
      } catch (e) {
      }
    }
  }

  private async compileModuleRecursive(compiled: CompiledModule): Promise<void> {
    if (this.compiledModuleTypes.has(compiled.metatype)) {
      return;
    }
    this.compiledModuleTypes.add(compiled.metatype);

    if (!this.container.has(compiled.metatype)) {
      this.container.register(compiled.metatype);
    }

    for (const importedModule of compiled.imports) {
      await this.compileModuleRecursive(importedModule);
    }

    const importedProviders = this.collectExportedProviders(compiled.imports);
    for (const provider of importedProviders) {
      if (!this.container.has(this.getProviderToken(provider))) {
        this.container.register(provider);
      }
    }

    for (const provider of compiled.providers) {
      const token = this.getProviderToken(provider);
      // APP_* enhancer providers were registered under unique tokens above.
      if (isAppEnhancerToken(token)) continue;
      if (!this.container.has(token)) {
        this.container.register(provider);
      }
    }

    for (const controller of compiled.controllers) {
      if (!this.container.has(controller)) {
        this.container.register(controller);
      }
    }
  }

  private collectExportedProviders(imports: CompiledModule[]): Provider[] {
    const providers: Provider[] = [];
    
    for (const importedModule of imports) {
      for (const provider of importedModule.providers) {
        const token = this.getProviderToken(provider);
        if (importedModule.exports.includes(token)) {
          providers.push(provider);
        }
      }
      
      const nestedExports = this.collectExportedProviders(importedModule.imports);
      for (const nested of nestedExports) {
        const token = this.getProviderToken(nested);
        if (importedModule.exports.includes(token)) {
          providers.push(nested);
        }
      }
    }
    
    return providers;
  }

  private getProviderToken(provider: Provider): InjectionToken {
    if (typeof provider === 'function') return provider;
    return (provider as any).provide;
  }
}
