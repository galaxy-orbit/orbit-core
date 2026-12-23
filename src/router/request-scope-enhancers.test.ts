import 'reflect-metadata';
import { describe, test, expect } from 'bun:test';
import {
  OrbitFactory,
  Module,
  Controller,
  Get,
  Injectable,
  Inject,
  Optional,
  UseGuards,
  UsePipes,
  UseInterceptors,
  UseFilters,
  Scope,
  REQUEST,
  Query,
} from '../index';

/**
 * Regression coverage for the Phase-2 request-scope fast path.
 *
 * RequestHandler skips AsyncLocalStorage when the container looks static and
 * the route has no enhancers. An enhancer class that is REQUEST-scoped (or
 * injects REQUEST) but is only referenced from a decorator — not registered in
 * module providers — is auto-registered by the pipeline on first use, so the
 * scope must already be open on the first request.
 */

@Injectable({ scope: Scope.REQUEST })
class RequestScopedGuard {
  constructor(@Inject(REQUEST) public readonly request: any) {}
  canActivate(): boolean {
    return this.request?.headers?.get('x-allow') === 'yes';
  }
}

@Controller('unregistered-guard')
@UseGuards(RequestScopedGuard)
class UnregisteredGuardController {
  @Get()
  ok() {
    return { ok: true };
  }
}

@Module({ controllers: [UnregisteredGuardController] })
class UnregisteredGuardModule {}

@Injectable({ scope: Scope.REQUEST })
class RequestScopedPipes {
  constructor(@Inject(REQUEST) public readonly request: any) {}
  transform(value: any) {
    return { value, url: this.request?.url };
  }
}

@Controller('unregistered-pipe')
class UnregisteredPipeController {
  @Get()
  @UsePipes(RequestScopedPipes)
  ok(@Query('x') x: any) {
    return { ok: true, x };
  }
}

@Module({ controllers: [UnregisteredPipeController] })
class UnregisteredPipeModule {}

@Injectable({ scope: Scope.REQUEST })
class RequestScopedInterceptor {
  constructor(@Inject(REQUEST) public readonly request: any) {}
  async intercept(_context: any, next: any) {
    const result = await next.handle();
    return { ...result, interceptorUrl: this.request?.url };
  }
}

@Controller('unregistered-interceptor')
@UseInterceptors(RequestScopedInterceptor)
class UnregisteredInterceptorController {
  @Get()
  ok() {
    return { ok: true };
  }
}

@Module({ controllers: [UnregisteredInterceptorController] })
class UnregisteredInterceptorModule {}

@Injectable({ scope: Scope.REQUEST })
class RequestScopedFilter {
  constructor(@Inject(REQUEST) public readonly request: any) {}
  catch(exception: any) {
    return { caught: exception.message, filterUrl: this.request?.url };
  }
}

@Controller('unregistered-filter')
@UseFilters(RequestScopedFilter)
class UnregisteredFilterController {
  @Get()
  fail(): any {
    throw new Error('boom');
  }
}

@Module({ controllers: [UnregisteredFilterController] })
class UnregisteredFilterModule {}

@Injectable({ scope: Scope.REQUEST })
class RegisteredRequestScopedGuard {
  constructor(@Inject(REQUEST) public readonly request: any) {}
  canActivate(): boolean {
    return this.request?.headers?.get('x-allow') === 'yes';
  }
}

@Controller('registered-guard')
@UseGuards(RegisteredRequestScopedGuard)
class RegisteredGuardController {
  @Get()
  ok() {
    return { ok: true };
  }
}

@Module({
  controllers: [RegisteredGuardController],
  providers: [RegisteredRequestScopedGuard],
})
class RegisteredGuardModule {}

@Injectable({ scope: Scope.REQUEST })
class ControllerDep {
  constructor(@Inject(REQUEST) public readonly request: any) {}
}

@Controller('injected-request')
class InjectedRequestController {
  constructor(
    private readonly dep: ControllerDep,
    @Inject(REQUEST) private readonly request: any
  ) {}
  @Get()
  ok() {
    return { url: this.request.url, depUrl: this.dep.request.url };
  }
}

@Module({
  controllers: [InjectedRequestController],
  providers: [ControllerDep],
})
class InjectedRequestModule {}

describe('request scope on first request (unregistered enhancers)', () => {
  test('unregistered REQUEST-scoped @UseGuards class gets REQUEST on the first request', async () => {
    const app = await OrbitFactory.create(UnregisteredGuardModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const allowed = await fetch(`http://127.0.0.1:${app.port}/unregistered-guard`, {
        headers: { 'x-allow': 'yes' },
      });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({ ok: true });

      // Denying path still works on later requests.
      const denied = await fetch(`http://127.0.0.1:${app.port}/unregistered-guard`);
      expect(denied.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  test('unregistered REQUEST-scoped @UsePipes class gets REQUEST on the first request', async () => {
    const app = await OrbitFactory.create(UnregisteredPipeModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/unregistered-pipe?x=42`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      // The pipe receives the request-bound REQUEST token on the first call.
      expect(body.x).toEqual({ value: '42', url: expect.stringContaining('/unregistered-pipe?x=42') });
    } finally {
      await app.close();
    }
  });

  test('unregistered REQUEST-scoped @UseInterceptors class gets REQUEST on the first request', async () => {
    const app = await OrbitFactory.create(UnregisteredInterceptorModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/unregistered-interceptor`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.interceptorUrl).toContain('/unregistered-interceptor');
    } finally {
      await app.close();
    }
  });

  test('unregistered REQUEST-scoped @UseFilters class gets REQUEST on the first request', async () => {
    const app = await OrbitFactory.create(UnregisteredFilterModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/unregistered-filter`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.caught).toBe('boom');
      expect(body.filterUrl).toContain('/unregistered-filter');
    } finally {
      await app.close();
    }
  });

  test('registered REQUEST-scoped provider guard still gets the bound request', async () => {
    const app = await OrbitFactory.create(RegisteredGuardModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const allowed = await fetch(`http://127.0.0.1:${app.port}/registered-guard`, {
        headers: { 'x-allow': 'yes' },
      });
      expect(allowed.status).toBe(200);
      const denied = await fetch(`http://127.0.0.1:${app.port}/registered-guard`);
      expect(denied.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  test('controller injecting REQUEST still receives its own request per call', async () => {
    const app = await OrbitFactory.create(InjectedRequestModule, { logger: false, security: false });
    await app.listen(0);
    try {
      const base = `http://127.0.0.1:${app.port}/injected-request`;
      const first = await (await fetch(`${base}?n=1`)).json();
      const second = await (await fetch(`${base}?n=2`)).json();
      expect(first.url).toContain('n=1');
      expect(first.depUrl).toContain('n=1');
      expect(second.url).toContain('n=2');
      expect(second.depUrl).toContain('n=2');
    } finally {
      await app.close();
    }
  });
});
