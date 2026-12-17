import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { RouteExplorer, RequestHandler, OrbitResponse } from './route-explorer';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post } from '../decorators/http-methods.decorator';
import { Container } from '../container/container';
import {
  Body, Param, Res, Req, UsePipes, ValidationPipe, createZodDto, getParamMetadata,
} from '@galaxy-stack/orbit-common';

/** DTO class carrying a Zod-compatible schema (same shape as @galaxy-stack/orbit-validation DTOs). */
const CreateUserSchema = {
  safeParse: (data: any) => {
    if (data && typeof data.name === 'string' && data.name.length >= 2 && typeof data.age === 'number') {
      return { success: true as const, data: { name: data.name.trim(), age: data.age } };
    }
    return {
      success: false as const,
      error: { issues: [{ path: ['name'], message: 'name must be at least 2 chars and age a number' }] },
    };
  },
};
class CreateUserDto {
  static schema = CreateUserSchema;
  name!: string;
  age!: number;
}

class NumberPipe {
  transform(value: any) { return Number(value); }
}

@Controller('dto')
class DtoController {
  @Post()
  @UsePipes(new ValidationPipe({ scope: 'body' }))
  create(@Body() body: CreateUserDto) {
    return { name: body.name, age: body.age, isDto: body instanceof CreateUserDto };
  }

  @Get('id/:id')
  @UsePipes(new ValidationPipe({ scope: 'param' }))
  byId(@Param('id', NumberPipe) id: number) {
    return { id };
  }
}

@Controller('sync-res')
class SyncResController {
  // Only @Param/@Req/@Res: hits the synchronous fast path (no query/body/headers).
  @Get(':id')
  sync(@Param('id') id: string, @Req() req: Request, @Res() res: OrbitResponse) {
    res.status(202).header('x-id', id).json({ id, url: req.url, hasJson: typeof res.json === 'function' });
  }
}

describe('param metatype population + DTO validation', () => {
  test('@Body() captures design:paramtypes metatype', () => {
    const meta = getParamMetadata(DtoController.prototype, 'create');
    expect(meta).toHaveLength(1);
    expect(meta[0].metatype).toBe(CreateUserDto);
  });

  test('ValidationPipe validates DTO body via metatype.schema', async () => {
    const container = new Container();
    container.register(DtoController);
    const explorer = new RouteExplorer(container);
    const handler = new RequestHandler(container);
    const routes = await explorer.explore([DtoController]);
    const route = routes.find(r => r.method === 'POST' && r.path === '/dto')!;

    const ok = await handler.handle(route, new Request('http://localhost/dto', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  Ada  ', age: 30 }),
    }), {});
    expect(ok.status).toBe(200);
    // transform: true returns parsed schema data
    expect(await ok.json()).toEqual({ name: 'Ada', age: 30, isDto: false });

    const bad = await handler.handle(route, new Request('http://localhost/dto', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', age: 'nope' }),
    }), {});
    expect(bad.status).toBe(400);
    const body = await bad.json();
    expect(body.message).toContain('name must be at least 2 chars');
  });

  test('ValidationPipe with scope: param validates only params', async () => {
    const container = new Container();
    container.register(DtoController);
    const explorer = new RouteExplorer(container);
    const handler = new RequestHandler(container);
    const routes = await explorer.explore([DtoController]);
    const route = routes.find(r => r.method === 'GET' && r.path === '/dto/id/:id')!;

    // Since DtoController.byId param type is not a DTO with schema, ValidationPipe leaves it alone.
    const res = await handler.handle(route, new Request('http://localhost/dto/id/5'), { id: '5' });
    expect(res.status).toBe(200);
  });
});

describe('sync path @Res() support', () => {
  test('handler with only @Param/@Req/@Res gets OrbitResponse and sends buffered body', async () => {
    const container = new Container();
    container.register(SyncResController);
    const explorer = new RouteExplorer(container);
    const handler = new RequestHandler(container);
    const routes = await explorer.explore([SyncResController]);
    const route = routes[0];

    const res = await handler.handle(route, new Request('http://localhost/sync-res/42'), { id: '42' });
    expect(res.status).toBe(202);
    expect(res.headers.get('x-id')).toBe('42');
    expect(await res.json()).toEqual({ id: '42', url: 'http://localhost/sync-res/42', hasJson: true });
  });
});
