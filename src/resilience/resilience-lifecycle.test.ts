import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import 'reflect-metadata';
import {
  CircuitBreaker, CircuitBreakerRegistry, circuitBreakerRegistry, withCircuitBreaker,
  circuitBreaker, CircuitOpenError,
} from './circuit-breaker';
import { VersioningManager, versioningManager, VersioningType } from '../versioning/versioning';
import { GracefulShutdownManager, getGracefulShutdownManager, gracefulShutdown } from '../lifecycle/graceful-shutdown';
import {
  isPrimaryProcess, isWorkerProcess, notifyReady, onShutdown, ClusterManager,
} from '../cluster/cluster';

describe('CircuitBreaker — resilience extra branches', () => {
  test('half-open allows a single probe call; concurrent probe gets CircuitOpenError("testing")', async () => {
    let resolveAction!: (v: string) => void;
    const firstDelay = new Promise<string>((r) => { resolveAction = r; });
    let call = 0;
    const cb = new CircuitBreaker(async () => {
      call++;
      if (call === 1) return firstDelay;
      return 'recovered';
    }, { volumeThreshold: 1, failureThreshold: 1, successThreshold: 1, resetTimeout: 5 });

    // Simulate failure to open, then allow reset timeout to elapse
    const failCb = new CircuitBreaker(async () => { throw new Error('down'); }, {
      volumeThreshold: 1, failureThreshold: 1, successThreshold: 1, resetTimeout: 5,
    });
    await expect(failCb.execute()).rejects.toThrow('down');
    expect(failCb.currentState).toBe('open');
    await Bun.sleep(12);
    const probe = failCb.execute();
    await expect(probe).rejects.toThrow('down');
    expect(failCb.currentState).toBe('open');

    // Now test concurrency guard in half-open state on the first breaker
    const slow = new CircuitBreaker(async () => {
      await Bun.sleep(30);
      return 'ok';
    }, { volumeThreshold: 1, failureThreshold: 1, successThreshold: 1, resetTimeout: 5 });
    // Force open via forceOpen + wait reset timeout
    slow.forceOpen();
    await Bun.sleep(10);
    const p1 = slow.execute();
    const p2 = slow.execute();
    await expect(p2).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(p2).rejects.toThrow('testing');
    expect(await p1).toBe('ok');
  });

  test('isFailure predicate skips onFailure for non-failure errors', async () => {
    let failures = 0;
    class IgnoredError extends Error {}
    const cb = new CircuitBreaker(async () => { throw new IgnoredError('ignore me'); }, {
      volumeThreshold: 1, failureThreshold: 1,
      isFailure: (e) => !(e instanceof IgnoredError),
      onFailure: () => { failures++; },
    });
    await expect(cb.execute()).rejects.toBeInstanceOf(IgnoredError);
    expect(failures).toBe(0);
    expect(cb.currentState).toBe('closed');
    expect(cb.stats.failures).toBe(0);
  });

  test('forceClosed transitions to closed; forceOpen sets lastFailureTime; half-open success counts toward successThreshold', async () => {
    const transitions: string[] = [];
    const cb = new CircuitBreaker(async () => 'ok', {
      volumeThreshold: 1, failureThreshold: 2, successThreshold: 2, resetTimeout: 5,
      onStateChange: (from, to) => transitions.push(`${from}->${to}`),
    });
    cb.forceClosed();
    cb.forceOpen();
    expect(cb.currentState).toBe('open');
    expect(cb.stats.lastFailureTime).not.toBeNull();
    await Bun.sleep(10);
    // First half-open success: stays half-open
    expect(await cb.execute()).toBe('ok');
    expect(cb.currentState).toBe('half-open');
    // Second success closes circuit
    expect(await cb.execute()).toBe('ok');
    expect(cb.currentState).toBe('closed');
    expect(transitions).toEqual(['closed->open', 'open->half-open', 'half-open->closed']);
  });

  test('volumeThreshold prevents opening before enough total calls', async () => {
    const cb = new CircuitBreaker(async () => { throw new Error('x'); }, { volumeThreshold: 3, failureThreshold: 1 });
    await expect(cb.execute()).rejects.toThrow('x');
    await expect(cb.execute()).rejects.toThrow('x');
    expect(cb.currentState).toBe('closed');
    await expect(cb.execute()).rejects.toThrow('x');
    expect(cb.currentState).toBe('open');
  });

  test('registry register/get/getOrCreate/remove/clear/getAllStats/resetAll', async () => {
    const registry = new CircuitBreakerRegistry();
    const action = async () => 'v';
    const a = registry.register('a', action);
    expect(registry.get('a')).toBe(a);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.getOrCreate('a', action)).toBe(a);
    const b = registry.getOrCreate('b', action);
    expect(b).toBeInstanceOf(CircuitBreaker);
    expect(registry.getAllStats().get('a')?.state).toBe('closed');
    b.forceOpen();
    registry.resetAll();
    expect(b.currentState).toBe('closed');
    expect(registry.remove('a')).toBe(true);
    expect(registry.remove('a')).toBe(false);
    registry.clear();
    expect(registry.getAllStats().size).toBe(0);
  });

  test('withCircuitBreaker caches breaker per name; circuitBreaker creates a one-offs', async () => {
    circuitBreakerRegistry.clear();
    const fn = withCircuitBreaker('shared', async () => 42);
    expect(await fn()).toBe(42);
    expect(circuitBreakerRegistry.get('shared')).toBeDefined();
    expect(await circuitBreaker(async () => 'one-off')).toBe('one-off');
  });
});

describe('VersioningManager — extra branches', () => {
  test('custom extractor takes precedence', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'custom', extractor: () => '9' });
    expect(vm.extractVersion(new Request('http://localhost/v1/x'))).toBe('9');
  });

  test('unsupported type returns null; header custom name; media legacy compact form', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'custom' });
    expect(vm.extractVersion(new Request('http://localhost/v1/x'))).toBeNull();

    vm.configure({ type: 'header', header: 'X-Custom-Ver' });
    expect(vm.extractVersion(new Request('http://localhost/x', { headers: { 'X-Custom-Ver': '7' } }))).toBe('7');

    vm.configure({ type: 'media', key: 'v' });
    expect(vm.extractVersion(new Request('http://localhost/x', { headers: { Accept: 'application/json; v=3' } }))).toBe('3');

    vm.configure({ type: 'media' });
    expect(vm.extractVersion(new Request('http://localhost/x', { headers: { Accept: 'application/json; version2' } }))).toBe('2');
    expect(vm.extractVersion(new Request('http://localhost/x'))).toBeNull();
  });

  test('stripVersionFromUri/stripVersionFromPath removes the version segment', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri' });
    expect(vm.stripVersionFromUri(new Request('http://localhost/v2/users/1'))).toEqual({ path: '/users/1', version: '2' });
    expect(vm.stripVersionFromPath('/v1')).toEqual({ path: '/', version: '1' });
    expect(vm.stripVersionFromPath('/users')).toEqual({ path: '/users', version: null });
    expect(vm.stripVersionFromPath('/v1/users/v2')).toEqual({ path: '/users/v2', version: '1' });

    const nonUri = new VersioningManager();
    nonUri.configure({ type: 'header' });
    expect(nonUri.stripVersionFromPath('/v1/users')).toEqual({ path: '/v1/users', version: null });
    expect(nonUri.stripVersionFromUri(new Request('http://localhost/v1/users'))).toEqual({ path: '/v1/users', version: null });
  });

  test('getOptions returns configured options with defaults', () => {
    const vm = new VersioningManager();
    expect(vm.getOptions()).toBeNull();
    vm.configure({ type: VersioningType.URI });
    expect(vm.getOptions()).toMatchObject({ type: 'uri', prefix: 'v', header: 'X-API-Version', key: 'version' });
  });

  test('matchVersion returns true when no request version and no default; false on mismatch; arrays intersect', () => {
    const vm = new VersioningManager();
    expect(vm.matchVersion(null, '1')).toBe(true);
    vm.configure({ type: 'uri' });
    expect(vm.matchVersion('2', '1')).toBe(false);
    expect(vm.matchVersion(['1', '3'], ['2', '3'])).toBe(true);
    expect(vm.matchVersion('1', ['2', '3'])).toBe(false);
  });

  test('buildVersionedPath handles trailing slash and prefix: false; versioningManager singleton default unconfigured', () => {
    const vm = new VersioningManager();
    vm.configure({ type: 'uri' });
    expect(vm.buildVersionedPath('/users', '2')).toBe('/v2/users');
    expect(vm.buildVersionedPath('users', '2')).toBe('/v2/users');
    vm.configure({ type: 'uri', prefix: false });
    expect(vm.buildVersionedPath('/users', '2')).toBe('/2/users');
    vm.configure({ type: 'header' });
    expect(vm.buildVersionedPath('/users', '2')).toBe('/users');
    expect(versioningManager.getOptions()).toBeNull();
  });
});

describe('GracefulShutdownManager — lifecycle coverage', () => {
  test('tracks and completes requests; activeRequestCount/pendingRequests', () => {
    const mgr = new GracefulShutdownManager();
    expect(mgr.isInShutdown).toBe(false);
    expect(mgr.activeRequestCount).toBe(0);
    const id = mgr.trackRequest(new Request('http://localhost/a', { method: 'POST' }));
    expect(typeof id).toBe('string');
    expect(mgr.activeRequestCount).toBe(1);
    expect(mgr.pendingRequests[0]).toMatchObject({ path: '/a', method: 'POST' });
    mgr.completeRequest(id);
    expect(mgr.activeRequestCount).toBe(0);
  });

  test('createMiddleware returns 503 while shutting down and tracks requests otherwise', async () => {
    const mgr = new GracefulShutdownManager({ timeout: 50 });
    const mw = mgr.createMiddleware();
    const ok = await mw(new Request('http://localhost/x'), async () => {
      expect(mgr.activeRequestCount).toBe(1);
      return new Response('ok');
    });
    expect(await ok.text()).toBe('ok');
    expect(mgr.activeRequestCount).toBe(0);

    // Force shutdown (no pending requests) -> middleware returns 503
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mgr.initiateShutdown();
      // idempotent
      await mgr.initiateShutdown();
      expect(mgr.isInShutdown).toBe(true);
      const rejected = await mw(new Request('http://localhost/x'), async () => new Response('never'));
      expect(rejected.status).toBe(503);
      expect(rejected.headers.get('retry-after')).toBe('30');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('initiateShutdown runs server stop(false), shutdown callbacks (catching errors), onShutdown, then stop(true)', async () => {
    const calls: string[] = [];
    const mgr = new GracefulShutdownManager({
      timeout: 100,
      onShutdown: () => { calls.push('onShutdown'); },
    });
    mgr.registerServer({ stop: (force?: boolean) => { calls.push(`stop:${force}`); } });
    mgr.registerShutdownCallback(() => { calls.push('cb1'); });
    mgr.registerShutdownCallback(() => { throw new Error('cb fail'); });

    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await mgr.initiateShutdown();
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }

    expect(calls).toEqual(['stop:false', 'cb1', 'onShutdown', 'stop:true']);
  });

  test('shutdown timeout forces exit with configured code when requests stay pending', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit:${code}`); }) as any);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mgr = new GracefulShutdownManager({ timeout: 20, forceExitCode: 7 });
      mgr.trackRequest(new Request('http://localhost/hung'));
      await expect(mgr.initiateShutdown()).rejects.toThrow('exit:7');
      expect(exitSpy).toHaveBeenCalledWith(7);
    } finally {
      exitSpy.mockRestore();
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('shutdown timeout without forceExitCode completes gracefully', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mgr = new GracefulShutdownManager({ timeout: 15, forceExitCode: undefined as any });
      mgr.trackRequest(new Request('http://localhost/hung'));
      await mgr.initiateShutdown();
      expect(mgr.isInShutdown).toBe(true);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('setupSignalHandlers registers signal listeners (then removes them)', () => {
    const onSpy = spyOn(process, 'on').mockImplementation((() => process) as any);
    try {
      const mgr = new GracefulShutdownManager({ signals: ['SIGTERM', 'SIGUSR2'] });
      mgr.setupSignalHandlers();
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGUSR2', expect.any(Function));
    } finally {
      onSpy.mockRestore();
    }
  });

  test('getGracefulShutdownManager returns singleton; gracefulShutdown wires handlers', () => {
    const onSpy = spyOn(process, 'on').mockImplementation((() => process) as any);
    try {
      const first = getGracefulShutdownManager();
      const second = getGracefulShutdownManager({ timeout: 1 });
      expect(first).toBe(second);
      expect(gracefulShutdown()).toBe(first);
    } finally {
      onSpy.mockRestore();
    }
  });
});

describe('Cluster helpers', () => {
  test('isPrimaryProcess/isWorkerProcess report main thread in Bun', () => {
    expect(isPrimaryProcess()).toBe(true);
    expect(isWorkerProcess()).toBe(false);
  });

  test('notifyReady/onShutdown are no-ops in main thread', () => {
    expect(() => notifyReady()).not.toThrow();
    expect(() => onShutdown(() => {})).not.toThrow();
  });

  test('constructor options merge; workerCount starts at 0; stats zeroed', () => {
    const mgr = new ClusterManager({ workers: 2, workerScript: '/nonexistent.js' });
    expect(mgr.workerCount).toBe(0);
    expect(mgr.activeWorkers).toEqual([]);
    expect(mgr.getStats()).toEqual({ totalWorkers: 0, activeWorkers: 0, crashedWorkers: 0, totalRespawns: 0 });
  });
});
