import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Type, InjectionToken } from '../interfaces/type.interface';
import {
  type Provider,
  type FactoryProvider,
  Scope,
  isClassProvider,
  isValueProvider,
  isFactoryProvider,
  isExistingProvider,
  getProviderToken,
} from '../interfaces/provider.interface';
import { Reflector } from '../metadata/reflection';
import { METADATA_KEYS } from '../metadata/constants';
import { REQUEST } from '@galaxy-stack/orbit-common';

interface InstanceWrapper<T = any> {
  instance?: T;
  provider: Provider<T>;
  scope: Scope;
  isResolved: boolean;
  /** In-flight singleton creation promise (dedupes concurrent first resolutions). */
  pending?: Promise<any>;
  /** Resolved transitive scope when this provider depends on a REQUEST provider. */
  effectiveScope?: Scope;
}

/** Per-request store for REQUEST and TRANSIENT scoped providers. */
type RequestStore = Map<InjectionToken, any>;

export class Container {
  private providers = new Map<InjectionToken, InstanceWrapper>();
  private requestStore = new AsyncLocalStorage<RequestStore>();
  private effectiveScopeCache = new Map<InjectionToken, Scope>();
  /** Per-async-chain resolution stack so concurrent requests never share it. */
  private resolutionStacks = new AsyncLocalStorage<InjectionToken[]>();

  /** Registered provider wrappers keyed by token (read by orbit-swagger). */
  get providersMap(): Map<InjectionToken, InstanceWrapper> {
    return this.providers;
  }

  register<T>(provider: Provider<T>): void {
    const token = getProviderToken(provider);
    const scope = this.getScope(provider);

    // Re-registering a token replaces the wrapper entirely, which invalidates
    // any cached singleton so overrides take effect.
    this.providers.set(token, {
      provider,
      scope,
      isResolved: false,
    });

    // Providers that depend on this token may have cached a stale effective
    // scope; clear the derived cache so it is recomputed lazily.
    this.effectiveScopeCache.clear();
  }

  registerMany(providers: Provider[]): void {
    for (const provider of providers) {
      this.register(provider);
    }
  }

  has(token: InjectionToken): boolean {
    return this.providers.has(token);
  }

  /**
   * Run `fn` inside a request-scoped resolution context. REQUEST providers are
   * created once per context; TRANSIENT providers are created fresh on every
   * resolution inside it. Singleton providers are unaffected.
   */
  runWithRequestScope<T>(fn: () => T): T {
    return this.requestStore.run(new Map(), fn);
  }

  /** The current request store, or undefined when outside a request. */
  getRequestStore(): RequestStore | undefined {
    return this.requestStore.getStore();
  }

  /**
   * Bind a value to the current request store (e.g. the REQUEST token).
   * Returns false when called outside a request scope.
   */
  setRequestValue<T = any>(token: InjectionToken<T>, value: T): boolean {
    const store = this.requestStore.getStore();
    if (!store) return false;
    store.set(token, value);
    return true;
  }

  /** Read a value from the current request store. */
  getRequestValue<T = any>(token: InjectionToken<T>): T | undefined {
    return this.requestStore.getStore()?.get(token);
  }

  /** True when the current async context is inside `runWithRequestScope`. */
  isInRequestScope(): boolean {
    return this.requestStore.getStore() !== undefined;
  }

  private getResolutionStack(): InjectionToken[] {
    return this.resolutionStacks.getStore() ?? [];
  }

  private withResolution<T>(token: InjectionToken, fn: () => Promise<T>): Promise<T> {
    const nextStack = [...this.getResolutionStack(), token];
    return this.resolutionStacks.run(nextStack, fn);
  }

  private checkCircular(token: InjectionToken): void {
    const stack = this.getResolutionStack();
    if (stack.includes(token)) {
      const chain = stack.map(t => this.getTokenName(t)).join(' -> ');
      throw new Error(`Circular dependency detected: ${chain} -> ${this.getTokenName(token)}`);
    }
  }

  async resolve<T = any>(token: InjectionToken<T>): Promise<T> {
    const store = this.requestStore.getStore();

    // Request-bound values (REQUEST token, REQUEST-scoped instances) live in
    // the store and always take precedence over global registrations.
    if (store && store.has(token)) {
      return store.get(token);
    }

    const wrapper = this.providers.get(token);

    if (!wrapper) {
      if (token === REQUEST) {
        throw new Error(
          'The REQUEST token is only available inside a request scope. ' +
          'Inject it into a REQUEST-scoped provider or a controller handling a request.'
        );
      }
      if (typeof token === 'function' && Reflector.isInjectable(token)) {
        this.register(token as Type<T>);
        return this.resolve(token);
      }
      throw new Error(
        `No provider found for ${this.getTokenName(token)}. ` +
        `Make sure it is registered and decorated with @Injectable().`
      );
    }

    const scope = this.computeEffectiveScope(token, wrapper);

    if (scope === Scope.DEFAULT && wrapper.isResolved && wrapper.instance !== undefined) {
      return wrapper.instance;
    }
    if (scope === Scope.DEFAULT && wrapper.pending) {
      return wrapper.pending;
    }

    if (scope === Scope.TRANSIENT) {
      return this.createInstance<T>(wrapper);
    }

    if (scope === Scope.REQUEST) {
      if (store) {
        return this.resolveInStore<T>(token, wrapper, store);
      }
      // Outside any request scope: behave like a fresh transient instance so
      // callers (e.g. tests) still get a usable object without cross-request
      // singleton leakage.
      return this.createInstance<T>(wrapper);
    }

    this.checkCircular(token);

    // The resolution stack lives in AsyncLocalStorage, so it is scoped to this
    // async chain (per-request isolation) and restored automatically.
    const pending = this.withResolution(token, async () => {
      try {
        const instance = await this.createInstance<T>(wrapper);
        wrapper.instance = instance;
        wrapper.isResolved = true;
        return instance;
      } finally {
        wrapper.pending = undefined;
      }
    });
    wrapper.pending = pending;
    return pending;
  }

  /**
   * Effective lifetime of a registered provider (REQUEST when it is or
   * transitively depends on a REQUEST-scoped provider). Returns undefined for
   * unknown tokens.
   */
  getEffectiveScope(token: InjectionToken): Scope | undefined {
    const wrapper = this.providers.get(token);
    if (!wrapper) return undefined;
    return this.computeEffectiveScope(token, wrapper);
  }

  /**
   * Effective lifetime of a provider: a DEFAULT provider that (transitively)
   * depends on a REQUEST-scoped provider becomes REQUEST-scoped, matching
   * NestJS bubbling semantics and preventing cross-request singleton leaks.
   */
  private computeEffectiveScope(token: InjectionToken, wrapper: InstanceWrapper, seen = new Set<InjectionToken>()): Scope {
    if (wrapper.scope !== Scope.DEFAULT) return wrapper.scope;
    const cached = this.effectiveScopeCache.get(token);
    if (cached) return cached;
    if (seen.has(token)) return Scope.DEFAULT;
    seen.add(token);

    let scope: Scope = Scope.DEFAULT;
    for (const dep of this.getProviderDependencies(wrapper.provider)) {
      if (dep === token) continue;
      // Injecting the REQUEST token makes a provider request-scoped, matching
      // NestJS semantics: REQUEST is only available per request, so caching the
      // instance as a singleton would leak the first request into every later
      // one. REQUEST is bound in the per-request store, never registered as a
      // provider, so there is no wrapper to inspect here.
      if (dep === REQUEST) {
        scope = Scope.REQUEST;
        break;
      }
      const depWrapper = this.providers.get(dep);
      if (!depWrapper) continue;
      const depScope = this.computeEffectiveScope(dep, depWrapper, seen);
      if (depScope === Scope.REQUEST) {
        scope = Scope.REQUEST;
        break;
      }
    }

    this.effectiveScopeCache.set(token, scope);
    return scope;
  }

  /** Static dependency tokens of a provider (constructor params or factory inject). */
  private getProviderDependencies(provider: Provider): InjectionToken[] {
    if (isFactoryProvider(provider)) return provider.inject || [];
    if (isClassProvider(provider)) return this.getClassDependencies(provider.useClass);
    // Aliases resolve their target through the container, so they must inherit
    // the target's effective scope. Without this, a `useExisting` alias of a
    // REQUEST-scoped provider is cached as a singleton and leaks the first
    // request's instance to every later request.
    if (isExistingProvider(provider)) return [provider.useExisting];
    if (isValueProvider(provider)) return [];
    if (typeof provider === 'function') return this.getClassDependencies(provider);
    return [];
  }

  private getClassDependencies(target: Type): InjectionToken[] {
    const paramTypes = Reflector.getConstructorParams(target);
    const deps: InjectionToken[] = [];
    for (let i = 0; i < paramTypes.length; i++) {
      const injected = Reflector.getInjectionToken(target, i);
      const token = injected || paramTypes[i];
      if (token && token !== Object) deps.push(token);
    }
    return deps;
  }

  private async resolveInStore<T>(
    token: InjectionToken<T>,
    wrapper: InstanceWrapper<T>,
    store: RequestStore
  ): Promise<T> {
    if (store.has(token)) {
      return store.get(token);
    }
    this.checkCircular(token);
    return this.withResolution(token, async () => {
      const instance = await this.createInstance<T>(wrapper);
      store.set(token, instance);
      return instance;
    });
  }

  get<T = any>(token: InjectionToken<T>): T | undefined {
    const wrapper = this.providers.get(token);
    return wrapper?.instance;
  }

  clear(): void {
    this.providers.clear();
    this.effectiveScopeCache.clear();
  }

  async getAllInstances(): Promise<any[]> {
    const instances: any[] = [];
    for (const [token, wrapper] of this.providers) {
      if (wrapper.isResolved && wrapper.instance !== undefined) {
        instances.push(wrapper.instance);
      } else if (wrapper.scope === Scope.DEFAULT) {
        try {
          const instance = await this.resolve(token);
          instances.push(instance);
        } catch {
          // Lazily-resolvable providers that fail (e.g. missing optional deps)
          // must not break lifecycle hooks for the rest of the app.
        }
      }
    }
    return instances;
  }

  private async createInstance<T>(wrapper: InstanceWrapper<T>): Promise<T> {
    const { provider } = wrapper;

    if (isValueProvider(provider)) {
      return provider.useValue;
    }

    if (isFactoryProvider(provider)) {
      return this.resolveFactory(provider);
    }

    if (isExistingProvider(provider)) {
      return this.resolve(provider.useExisting);
    }

    if (isClassProvider(provider)) {
      return this.resolveClass(provider.useClass);
    }

    if (typeof provider === 'function') {
      return this.resolveClass(provider);
    }

    throw new Error(`Invalid provider: ${JSON.stringify(provider)}`);
  }

  private async resolveClass<T>(target: Type<T>): Promise<T> {
    const paramTypes = Reflector.getConstructorParams(target);
    const dependencies: any[] = [];

    for (let i = 0; i < paramTypes.length; i++) {
      const injectedToken = Reflector.getInjectionToken(target, i);
      const token = injectedToken || paramTypes[i];

      if (!token || token === Object) {
        const isOptional = this.isOptionalDependency(target, i);
        if (isOptional) {
          dependencies.push(undefined);
          continue;
        }
        throw new Error(
          `Cannot resolve dependency at index ${i} of ${target.name}. ` +
          `Consider using @Inject() decorator or check your TypeScript configuration.`
        );
      }

      const isOptional = this.isOptionalDependency(target, i);

      try {
        dependencies.push(await this.resolve(token));
      } catch (error) {
        if (isOptional) {
          dependencies.push(undefined);
        } else {
          throw error;
        }
      }
    }

    return new target(...dependencies);
  }

  private async resolveFactory<T>(provider: FactoryProvider<T>): Promise<T> {
    const inject = provider.inject || [];
    const dependencies: any[] = [];

    for (const token of inject) {
      dependencies.push(await this.resolve(token));
    }

    return provider.useFactory(...dependencies);
  }

  private getScope(provider: Provider): Scope {
    if (typeof provider === 'function') {
      return Reflector.getMetadata<Scope>(METADATA_KEYS.SCOPE, provider) || Scope.DEFAULT;
    }
    if (isClassProvider(provider) || isFactoryProvider(provider)) {
      return provider.scope || Scope.DEFAULT;
    }
    return Scope.DEFAULT;
  }

  private isOptionalDependency(target: Type, index: number): boolean {
    const optionalParams = Reflector.getMetadata<number[]>(METADATA_KEYS.OPTIONAL, target) || [];
    return optionalParams.includes(index);
  }

  private getTokenName(token: InjectionToken): string {
    if (typeof token === 'string') return token;
    if (typeof token === 'symbol') return token.toString();
    if (typeof token === 'function') return token.name || 'Anonymous';
    return String(token);
  }
}
