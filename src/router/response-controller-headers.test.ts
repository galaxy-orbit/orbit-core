import 'reflect-metadata';
import { describe, test, expect } from 'bun:test';
import { OrbitFactory, Module, Controller, Get, UseGuards, Injectable, APP_GUARD } from '../index';

@Injectable()
class LimitHeadersGuard {
  async canActivate(context: any): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const response = context.getResponse();
    response?.setHeader?.('X-RateLimit-Limit', '2');
    response?.setHeader?.('X-RateLimit-Remaining', '1');
    if (request.headers.get('x-block') === '1') {
      response?.setHeader?.('Retry-After', '7');
      return false;
    }
    return true;
  }
}

@Controller('limited')
@UseGuards(LimitHeadersGuard)
class LimitedController {
  @Get('ok')
  ok() {
    return { ok: true };
  }

  @Get('res')
  withRes(@Res() res: any) {
    res.header('X-Custom', 'yes');
    res.json({ ok: true });
  }
}

import { Res } from '@galaxy-stack/orbit-common';

@Module({ controllers: [LimitedController] })
class GuardHeadersModule {}

@Module({
  controllers: [LimitedController],
  providers: [{ provide: APP_GUARD, useClass: LimitHeadersGuard }],
})
class GlobalGuardHeadersModule {}

describe('response controller headers from guards', () => {
  test('controller guard can set headers even when the handler has no @Res()', async () => {
    const app = await OrbitFactory.create(GuardHeadersModule);
    await app.listen(0);
    try {
      const res = await fetch(`http://localhost:${app.port}/limited/ok`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-ratelimit-limit')).toBe('2');
      expect(res.headers.get('x-ratelimit-remaining')).toBe('1');
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await app.close();
    }
  });

  test('guard headers are preserved on 403 responses', async () => {
    const app = await OrbitFactory.create(GuardHeadersModule);
    await app.listen(0);
    try {
      const res = await fetch(`http://localhost:${app.port}/limited/ok`, {
        headers: { 'x-block': '1' },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('x-ratelimit-limit')).toBe('2');
      expect(res.headers.get('retry-after')).toBe('7');
    } finally {
      await app.close();
    }
  });

  test('APP_GUARD instance receives the response controller for regular routes', async () => {
    const app = await OrbitFactory.create(GlobalGuardHeadersModule);
    await app.listen(0);
    try {
      const res = await fetch(`http://localhost:${app.port}/limited/ok`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-ratelimit-limit')).toBe('2');
    } finally {
      await app.close();
    }
  });

  test('@Res() handler still sends its own buffered body and controller headers', async () => {
    const app = await OrbitFactory.create(GuardHeadersModule);
    await app.listen(0);
    try {
      const res = await fetch(`http://localhost:${app.port}/limited/res`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-custom')).toBe('yes');
      expect(res.headers.get('x-ratelimit-limit')).toBe('2');
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await app.close();
    }
  });

  test('ExecutionContextImpl defaults to a null response when none is passed', async () => {
    const { ExecutionContextImpl } = await import('../pipeline/execution-pipeline');
    class C { m() {} }
    const request = new Request('http://localhost/');
    const ctx = new ExecutionContextImpl(request, C as any, C.prototype.m);
    expect(ctx.getResponse()).toBeNull();
  });
});