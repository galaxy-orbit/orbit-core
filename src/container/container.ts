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
import { isForwardReference, type ForwardReference } from '../interfaces/module.interface';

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

/**
 * One in-flight resolution step. Frames live in an AsyncLocalStorage stack so
 * concurrent requests never share them; they track `viaForwardRef` edges and
 * the early (prototype) instance used to break a cyclic graph.
 */
interface ResolutionFrame {
  token: InjectionToken;
  /** True when the dependency edge that reached this frame used forwardRef(). */
  viaForwardRef: boolean;
  /** Early instance populated in place so cyclic dependents share the singleton. */
  provisional?: any;
}

/** Property dependency recorded by `@Inject()` on a class field. */
interface PropertyDependencyRecord {
  key: string | symbol;
  token: InjectionToken | ForwardReference;
}

/** Per-request store for REQUEST and TRANSIENT scoped providers. */
type RequestStore = Map<InjectionToken, any>;

export class Container {
  private providers = new Map<InjectionToken, InstanceWrapper>();
  private requestStore = new AsyncLocalStorage<RequestStore>();
  private effectiveScopeCache = new Map<InjectionToken, Scope>();
  /** Per-async-chain resolution stack so concurrent requests never share it. */
  private resolutionStacks = new AsyncLocalStorage<ResolutionFrame[]>();
  /** Cached answer to `hasRequestScopedProviders()`; invalidated on register/clear. */
  private hasRequestScoped: boolean | null = null;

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
    this.hasRequestScoped = null;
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
   * True when any registered provider needs per-request AsyncLocalStorage
   * isolation (REQUEST/TRANSIENT scope, or transitively depends on REQUEST).
   * Cached; invalidated whenever providers are registered or cleared.
   */
  hasRequestScopedProviders(): boolean {
    if (this.hasRequestScoped !== null) return this.hasRequestScoped;
    let needed = false;
    for (const [token, wrapper] of this.providers) {
      if (wrapper.scope === Scope.REQUEST || wrapper.scope === Scope.TRANSIENT) {
        needed = true;
        break;
      }
      if (this.computeEffectiveScope(token, wrapper) === Scope.REQUEST) {
        needed = true;
        break;
      }
    }
    this.hasRequestScoped = needed;
    return needed;
  }

  /**
   * Synchronously return an already-instantiated DEFAULT singleton, or
   * undefined when the token still requires async resolution (or is scoped).
   */
  resolveIfReady<T = any>(token: InjectionToken<T>): T | undefined {
    const store = this.requestStore.getStore();
    if (store && store.has(token)) return store.get(token);
    const wrapper = this.providers.get(token);
    if (!wrapper || !wrapper.isResolved || wrapper.instance === undefined) return undefined;
    if (this.computeEffectiveScope(token, wrapper) !== Scope.DEFAULT) return undefined;
    return wrapper.instance;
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

  private getResolutionStack(): ResolutionFrame[] {
    return this.resolutionStacks.getStore() ?? [];
  }

  private withResolution<T>(
    token: InjectionToken,
    viaForwardRef: boolean,
    fn: (frame: ResolutionFrame) => Promise<T>,
  ): Promise<T> {
    const frame: ResolutionFrame = { token, viaForwardRef };
    const nextStack = [...this.getResolutionStack(), frame];
    return this.resolutionStacks.run(nextStack, () => fn(frame));
  }

  private getTokenName(token: InjectionToken): string {
    if (typeof token === 'string') return token;
    if (typeof token === 'symbol') return token.toString();
    if (typeof token === 'function') return token.name || 'Anonymous';
    return String(token);
  }

  /**
   * Create the early instance handed to cyclic dependents. For class providers
   * it is a real prototype instance (so `instanceof` and methods work); the
   * constructed object is copied onto it in place once ready, which keeps
   * every reference identical to the singleton.
   */
  private createProvisional(wrapper: InstanceWrapper, token: InjectionToken): any {
    let ctor: any;
    if (typeof wrapper.provider === 'function') ctor = wrapper.provider;
    else if (isClassProvider(wrapper.provider)) ctor = wrapper.provider.useClass;
    if (!ctor && typeof token === 'function') ctor = token;
    if (typeof ctor === 'function' && ctor.prototype) {
      return Object.create(ctor.prototype);
    }
    return {};
  }

  async resolve<T = any>(token: InjectionToken<T>): Promise<T> {
    return this.resolveToken<T>(token, false);
  }

  /**
   * Resolve a dependency. `viaForwardRef` is true when the edge currently
   * being followed was declared with `forwardRef(...)`, which is what allows a
   * cycle to be broken with an early instance. Genuine cycles without any
   * forwardRef edge still throw the classic circular error.
   */
  private async resolveToken<T = any>(
    token: InjectionToken<T>,
    viaForwardRef: boolean,
  ): Promise<T> {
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
        return this.resolveToken(token, viaForwardRef);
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

    // Cycle detection: the token is already being constructed in this async
    // chain. Only a forwardRef edge *inside* the cycle (including the closing
    // edge) permits breaking it with an early instance — matching NestJS, where
    // a forwardRef outside the cycle does not make the cycle resolvable.
    const stack = this.getResolutionStack();
    const firstIndex = stack.findIndex((frame) => frame.token === token);
    if (firstIndex !== -1) {
      const forwardRefInsideCycle =
        viaForwardRef || stack.slice(firstIndex + 1).some((frame) => frame.viaForwardRef);
      if (!forwardRefInsideCycle) {
        const chain = stack.map((frame) => this.getTokenName(frame.token));
        chain.push(this.getTokenName(token));
        throw new Error(`Circular dependency detected: ${chain.join(' -> ')}`);
      }
      const cycleFrame = stack[firstIndex];
      if (cycleFrame.provisional === undefined) {
        cycleFrame.provisional = this.createProvisional(wrapper, token);
      }
      // A request-scoped early instance must also be visible through the store.
      if (store && !store.has(token)) {
        store.set(token, cycleFrame.provisional);
      }
      return cycleFrame.provisional;
    }

    if (scope === Scope.DEFAULT && wrapper.pending) {
      return wrapper.pending;
    }

    if (scope === Scope.TRANSIENT) {
      return this.withResolution(token, viaForwardRef, (frame) =>
        this.instantiateAndFinalize(wrapper, frame)
      );
    }

    if (scope === Scope.REQUEST) {
      if (store) {
        return this.resolveInStore<T>(token, wrapper, store, viaForwardRef);
      }
      // Outside any request scope: behave like a fresh transient instance so
      // callers (e.g. tests) still get a usable object without cross-request
      // singleton leakage.
      return this.withResolution(token, viaForwardRef, (frame) =>
        this.instantiateAndFinalize(wrapper, frame)
      );
    }

    // DEFAULT singleton. The resolution stack lives in AsyncLocalStorage, so
    // it is scoped to this async chain and restored automatically.
    const pending = this.withResolution(token, viaForwardRef, async (frame) => {
      try {
        const instance = await this.instantiateAndFinalize(wrapper, frame);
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
   * Create the instance for a wrapper, then merge it into any early instance
   * created to break a cycle so every reference is the identical object.
   */
  private async instantiateAndFinalize<T>(
    wrapper: InstanceWrapper<T>,
    frame: ResolutionFrame,
  ): Promise<T> {
    const created = await this.createInstance<T>(wrapper);
    if (frame.provisional === undefined || frame.provisional === created) {
      return created;
    }
    if (created !== null && typeof created === 'object' && typeof frame.provisional === 'object') {
      // Copy the constructed state onto the early instance so every holder of
      // the provisional reference (including cyclic dependents) sees the final
      // singleton with identical identity.
      Object.assign(frame.provisional, created);
      return frame.provisional;
    }
    return created;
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
    for (const rawDep of this.getProviderDependencies(wrapper.provider)) {
      const dep = unwrapForwardRef(rawDep);
      if (dep === undefined || dep === token) continue;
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

  /** Static dependency tokens of a provider (constructor params, factory inject, properties). */
  private getProviderDependencies(provider: Provider): (InjectionToken | ForwardReference)[] {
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

  private getClassDependencies(target: Type): (InjectionToken | ForwardReference)[] {
    const paramTypes = Reflector.getConstructorParams(target);
    const deps: (InjectionToken | ForwardReference)[] = [];
    for (let i = 0; i < paramTypes.length; i++) {
      const injected = Reflector.getInjectionToken(target, i);
      const token = injected || paramTypes[i];
      if (token && token !== Object) deps.push(token as any);
    }
    // Property injection dependencies also participate in scope bubbling.
    for (const prop of this.getPropertyDependencies(target)) {
      deps.push(prop.token);
    }
    return deps;
  }

  /** Property dependencies declared with `@Inject()` on a class. */
  private getPropertyDependencies(target: Type): PropertyDependencyRecord[] {
    if (typeof target !== 'function') return [];
    return (Reflect.getMetadata(METADATA_KEYS.PROPERTY_DEPS, target) || []) as PropertyDependencyRecord[];
  }

  private async resolveInStore<T>(
    token: InjectionToken<T>,
    wrapper: InstanceWrapper<T>,
    store: RequestStore,
    viaForwardRef: boolean,
  ): Promise<T> {
    if (store.has(token)) {
      return store.get(token);
    }
    return this.withResolution(token, viaForwardRef, async (frame) => {
      // Another branch inside the same store may have created it meanwhile.
      if (store.has(token)) return store.get(token);
      const instance = await this.instantiateAndFinalize<T>(wrapper, frame);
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
    this.hasRequestScoped = null;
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
      const raw = provider.useExisting as any;
      const viaForwardRef = isForwardReference(raw);
      return this.resolveToken(viaForwardRef ? raw.forwardRef() : raw, viaForwardRef);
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
      const rawInjected = Reflector.getInjectionToken(target, i);
      const rawToken = rawInjected || paramTypes[i];
      const isForward = isForwardReference(rawToken);
      const token = isForward ? unwrapForwardRef(rawToken) : rawToken;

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
        dependencies.push(await this.resolveToken(token, isForward));
      } catch (error) {
        if (isOptional) {
          dependencies.push(undefined);
        } else {
          throw error;
        }
      }
    }

    const instance = new target(...dependencies);
    await this.applyPropertyInjection(instance, target);
    return instance;
  }

  /**
   * Assign dependencies declared with `@Inject()` on class properties.
   * Optional properties that cannot be resolved are left untouched.
   */
  private async applyPropertyInjection(instance: any, target: Type): Promise<void> {
    if (!instance || typeof instance !== 'object') return;
    const properties = this.getPropertyDependencies(target);
    if (properties.length === 0) return;

    const optionalKeys: (string | symbol)[] =
      Reflect.getMetadata(METADATA_KEYS.OPTIONAL_PROPERTIES, target) || [];

    for (const prop of properties) {
      const isForward = isForwardReference(prop.token);
      const token = isForward ? unwrapForwardRef(prop.token) : prop.token;
      if (token === undefined || token === null || token === Object) continue;
      try {
        const value = await this.resolveToken(token, isForward);
        instance[prop.key as any] = value;
      } catch (error) {
        if (!optionalKeys.includes(prop.key)) throw error;
      }
    }
  }

  private async resolveFactory<T>(provider: FactoryProvider<T>): Promise<T> {
    const inject = provider.inject || [];
    const dependencies: any[] = [];

    for (const rawToken of inject) {
      const isForward = isForwardReference(rawToken);
      const token = isForward ? unwrapForwardRef(rawToken) : rawToken;
      dependencies.push(await this.resolveToken(token, isForward));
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
}

/** Unwrap a forwardRef wrapper to its target token (no-op for plain tokens). */
function unwrapForwardRef<T = any>(token: any): T {
  return (isForwardReference(token) ? token.forwardRef() : token) as T;
}
