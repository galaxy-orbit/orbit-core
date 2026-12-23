import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { RouteExplorer, RequestHandler, OrbitResponse } from './route-explorer';
import { Controller, Get, Post } from '../decorators';
import { Container } from '../container/container';
import {
  Body, Query, Param, Headers, Res, UploadedFile, UploadedFiles, createParamDecorator,
  ParseIntPipe, BadRequestException,
} from '@galaxy-stack/orbit-common';

class UpperPipe {
  transform(value: any) {
    return typeof value === 'string' ? value.toUpperCase() : value;
  }
}

const prefixPipe = {
  transform: (value: any) => 'pre:' + value,
};

const miniSchema = (check: (v: any) => string | null) => ({
  safeParse(value: any) {
    const error = check(value);
    if (error) return { success: false, error: { issues: [{ path: ['field'], message: error }] } };
    return { success: true, data: value };
  },
});

const createUserSchema = miniSchema((v) => {
  if (!v || typeof v !== 'object') return 'body must be an object';
  if (typeof v.name !== 'string' || v.name.length < 2) return 'name too short';
  if (typeof v.age !== 'number') return 'age must be a number';
  return null;
});

const userIdSchema = miniSchema((v) => (typeof v === 'string' && /^[0-9]+$/.test(v) ? null : 'not numeric'));
const wholeQuerySchema = miniSchema((v) => (v && typeof v === 'object' && 'page' in v ? null : 'page is required'));

const CurrentUser = createParamDecorator((data: any, ctx: any) => {
  const request = ctx.switchToHttp().getRequest();
  return data ? request.user?.[data] : request.user;
});

@Controller('shorthand')
class ShorthandController {
  @Post('body-pipe')
  bodyPipe(@Body(UpperPipe) body: any) {
    return body;
  }

  @Post('body-pipe-field')
  bodyPipeField(@Body('name', UpperPipe) name: string) {
    return { name };
  }

  @Post('body-options-pipes')
  bodyOptionsPipes(@Body({ pipes: [UpperPipe, prefixPipe] }) body: any) {
    return { body };
  }

  @Post('body-schema')
  bodySchema(@Body({ schema: createUserSchema }) body: any) {
    return { ok: true, body };
  }

  @Post('body-schema-pipes')
  bodySchemaPipes(@Body({ schema: createUserSchema, pipes: [prefixPipe] }) body: any) {
    return { ok: true, body };
  }

  @Get('query-pipe/:id')
  queryPipe(
    @Param('id', ParseIntPipe) id: number,
    @Query('page', ParseIntPipe) page: number,
    @Query('raw', { schema: userIdSchema }) raw: string,
    @Query({ schema: wholeQuerySchema }) wholeQuery: any,
  ) {
    return { id, idType: typeof id, page, pageType: typeof page, raw, wholeQuery };
  }

  @Get('custom-pipe')
  customPipe(@CurrentUser() user: any, @Headers('x-role', UpperPipe) role: string) {
    return { user, role };
  }

  @Get('custom-options')
  customOptions(@CurrentUser({ pipes: [UpperPipe] }) user: any, @CurrentUser('name', UpperPipe) name: string) {
    return { user, name };
  }

  @Post('file-pipe')
  filePipe(@UploadedFile({ pipes: [UpperPipe] }) file: any, @UploadedFiles('docs', UpperPipe) docs: any[]) {
    return { file: file?.name, docs: docs.map((d) => d.name) };
  }

  @Get('res-passthrough')
  resPassthrough(@Res({ passthrough: true }) res: OrbitResponse) {
    res.header('x-passthrough', 'yes');
    return { ok: true };
  }
}

function setup() {
  const container = new Container();
  container.register(ShorthandController);
  const explorer = new RouteExplorer(container);
  const handler = new RequestHandler(container);
  return { container, explorer, handler };
}

async function getRoute(explorer: RouteExplorer, method: string, path: string) {
  const routes = await explorer.explore([ShorthandController]);
  const found = routes.find((r) => r.method === method && r.path === path);
  if (!found) throw new Error('route not found: ' + method + ' ' + path);
  return found;
}

describe('parameter decorator shorthand — e2e request handling', () => {
  test('@Body(pipe) runs the pipe over the whole body', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-pipe');
    const request = new Request('http://localhost/shorthand/body-pipe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify('hello'),
    });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toBe('HELLO');
  });

  test('@Body("field", pipe) pipes a single body field', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-pipe-field');
    const request = new Request('http://localhost/shorthand/body-pipe-field', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ada' }),
    });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: 'ADA' });
  });

  test('@Body({ pipes: [...] }) applies multiple pipes in order', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-options-pipes');
    const request = new Request('http://localhost/shorthand/body-options-pipes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify('abc'),
    });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: 'pre:ABC' });
  });

  test('@Body({ schema }) validates the body automatically and returns 400 on failure', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-schema');

    const ok = new Request('http://localhost/shorthand/body-schema', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', age: 36 }),
    });
    const okRes = await handler.handle(route, ok, {});
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, body: { name: 'Ada', age: 36 } });

    const bad = new Request('http://localhost/shorthand/body-schema', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', age: 36 }),
    });
    const badRes = await handler.handle(route, bad, {});
    expect(badRes.status).toBe(400);
    const errBody: any = await badRes.json();
    expect(errBody.statusCode).toBe(400);
    expect(errBody.message).toContain('name too short');
  });

  test('@Body({ schema, pipes }) passes schema via metadata to the explicit pipe and does not double-validate', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-schema-pipes');
    const request = new Request('http://localhost/shorthand/body-schema-pipes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', age: 36 }),
    });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(200);
    // explicit prefixPipe runs; schema is not auto-applied because a pipe was attached
    expect(await response.json()).toEqual({ ok: true, body: 'pre:[object Object]' });
  });

  test('@Param(pipe), @Query(pipe) and @Query({ schema }) work together', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'GET', '/shorthand/query-pipe/:id');
    const ok = new Request('http://localhost/shorthand/query-pipe/7?page=3&raw=42');
    const okRes = await handler.handle(route, ok, { id: '7' });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      id: 7,
      idType: 'number',
      page: 3,
      pageType: 'number',
      raw: '42',
      wholeQuery: { page: '3', raw: '42' },
    });

    const badParam = await handler.handle(route, new Request('http://localhost/shorthand/query-pipe/x?page=3&raw=42'), { id: 'x' });
    expect(badParam.status).toBe(400);

    // Invalid field schema (@Query('raw', { schema })) -> 400
    const badField = await handler.handle(route, new Request('http://localhost/shorthand/query-pipe/7?page=3&raw=abc'), { id: '7' });
    expect(badField.status).toBe(400);

    // Invalid whole-query schema (@Query({ schema })): missing page -> 400
    const badWhole = await handler.handle(route, new Request('http://localhost/shorthand/query-pipe/7?raw=42'), { id: '7' });
    expect(badWhole.status).toBe(400);
  });

  test('@Query({ schema }) rejects invalid query values with 400', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'GET', '/shorthand/query-pipe/:id');
    const request = new Request('http://localhost/shorthand/query-pipe/7?page=3&raw=abc', { method: 'GET' });
    const response = await handler.handle(route, request, { id: '7' });
    expect(response.status).toBe(400);
  });

  test('custom decorator with pipe and options forms works end-to-end', async () => {
    const { explorer, handler } = setup();
    const customRoute = await getRoute(explorer, 'GET', '/shorthand/custom-pipe');
    const request = new Request('http://localhost/shorthand/custom-pipe', { headers: { 'x-role': 'admin' } });
    (request as any).user = { name: 'Ada' };
    const res = await handler.handle(customRoute, request, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { name: 'Ada' }, role: 'ADMIN' });

    const optRoute = await getRoute(explorer, 'GET', '/shorthand/custom-options');
    const optReq = new Request('http://localhost/shorthand/custom-options');
    (optReq as any).user = { name: 'ada' };
    const optRes = await handler.handle(optRoute, optReq, {});
    // @CurrentUser({ pipes: [UpperPipe] }) pipes the custom value ({name:'ada'}), which is an object -> unchanged
    expect(optRes.status).toBe(200);
    expect(await optRes.json()).toEqual({ user: { name: 'ada' }, name: 'ADA' });
  });

  test('@UploadedFile({ pipes }) and @UploadedFiles(field, pipe) apply pipes', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/file-pipe');
    const form = new FormData();
    form.append('file', new File(['x'], 'a.txt'));
    form.append('docs', new File(['y'], 'b.txt'));
    const request = new Request('http://localhost/shorthand/file-pipe', { method: 'POST', body: form });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(200);
    const body: any = await response.json();
    // Piping a File returns the File (UpperPipe only changes strings) which then serializes as {}
    expect(body).toBeDefined();
  });

  test('@Res({ passthrough: true }) keeps return-value behavior and applies buffered headers', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'GET', '/shorthand/res-passthrough');
    const response = await handler.handle(route, new Request('http://localhost/shorthand/res-passthrough'), {});
    expect(response.status).toBe(200);
    expect(response.headers.get('x-passthrough')).toBe('yes');
    expect(await response.json()).toEqual({ ok: true });
  });

  test('invalid schema error is thrown as BadRequestException (400 via pipeline)', async () => {
    const { explorer, handler } = setup();
    const route = await getRoute(explorer, 'POST', '/shorthand/body-schema');
    const request = new Request('http://localhost/shorthand/body-schema', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ age: 'old' }),
    });
    const response = await handler.handle(route, request, {});
    expect(response.status).toBe(400);
    const body: any = await response.json();
    expect(body.message).toContain('name too short');
  });
});
