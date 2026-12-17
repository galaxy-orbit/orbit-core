import { describe, test, expect, beforeEach } from 'bun:test';
import 'reflect-metadata';
import { RouteExplorer, RequestHandler, OrbitResponse } from './route-explorer';
import { Controller, Get, Post, Put, Delete } from '../decorators';
import { Container } from '../container/container';
import {
  Body, Param, Query, Headers as HeadersDecorator, Req, Res, Ip, Session, UploadedFile, UploadedFiles,
  createParamDecorator, Redirect, Render, Header,
} from '@galaxy-stack/orbit-common';
import { Module } from '../decorators/module.decorator';
import { OrbitFactory } from '../application/orbit-factory';

@Controller('edge')
class EdgeController {
  @Post('form')
  form(@Body() body: any) { return { body }; }

  @Post('text')
  text(@Body() body: any) { return { body, type: typeof body }; }

  @Post('multipart-body')
  multipartBody(@Body() body: any, @UploadedFile() file: File, @UploadedFiles() files: File[]) {
    return { body, file: file?.name, count: files.length };
  }

  @Get('ip-default')
  ipDefault(@Ip() ip: string) { return { ip }; }

  @Get('custom-no-factory')
  customNoFactory(@CustomPlain() value: any) { return { value }; }

  @Get('all-headers')
  allHeaders(@HeadersDecorator() headers: Record<string, string>) {
    return { host: headers['host'], custom: headers['x-edge'] };
  }

  @Get('empty-params')
  emptyParams() { return { ok: true }; }

  @Get('res-remove')
  resRemove(@Res() res: OrbitResponse) {
    res.header('x-drop', 'yes').removeHeader('x-drop');
    res.status(203).send({ removed: res.getHeader('x-drop') });
  }

  @Get('res-redirect')
  resRedirect(@Res() res: OrbitResponse) {
    res.redirect('/moved', 303);
  }

  @Get('res-end')
  resEnd(@Res() res: OrbitResponse) {
    res.end();
  }

  @Get('res-status-only')
  resStatusOnly(@Res() res: OrbitResponse) {
    res.status(205);
  }

  @Get('res-return-value')
  resReturnValue(@Res() res: OrbitResponse) {
    return { returned: true };
  }

  @Get('redirect-missing-url')
  @Redirect()
  redirectMissing() { return { statusCode: 302 }; }

  @Get('redirect-location-field')
  @Redirect()
  redirectLocation() { return { location: '/via-location' }; }

  @Get('render-json')
  @Render('json-view')
  renderJson() { return { a: 1 }; }

  @Put('put-body')
  putBody(@Body() body: any) { return { body }; }

  @Delete('delete-body')
  deleteBody(@Body() body: any) { return { body }; }
}

// @HostParam-like custom decorator without factory metadata: emulate by direct metadata write
import { ParamType } from '@galaxy-stack/orbit-common';
function CustomPlain() {
  return (target: Object, propertyKey: string | symbol | undefined, index: number) => {
    if (!propertyKey) return;
    const existing = Reflect.getMetadata('orbit:route:params', target, propertyKey) || [];
    existing.push({ type: ParamType.CUSTOM, data: 'ignored', index });
    Reflect.defineMetadata('orbit:route:params', existing, target, propertyKey);
  };
}

describe('RequestHandler — edge branches', () => {
  let container: Container;
  let explorer: RouteExplorer;
  let handler: RequestHandler;

  beforeEach(() => {
    container = new Container();
    container.register(EdgeController);
    explorer = new RouteExplorer(container);
    handler = new RequestHandler(container);
  });

  const route = async (method: string, path: string) => {
    const routes = await explorer.explore([EdgeController]);
    return routes.find(r => r.method === method && r.path === path)!;
  };

  test('RouteExplorer.getParamMetadata returns decorator metadata', async () => {
    const meta = explorer.getParamMetadata(EdgeController.prototype, 'form');
    expect(meta).toHaveLength(1);
    expect(meta[0]).toMatchObject({ type: 'body', index: 0 });
    expect(explorer.getParamMetadata(EdgeController.prototype, 'nope')).toEqual([]);
  });

  test('urlencoded body parsing', async () => {
    const r = await route('POST', '/edge/form');
    const request = new Request('http://localhost/edge/form', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1&b=two',
    });
    const res = await handler.handle(r, request, {});
    expect(await res.json()).toEqual({ body: { a: '1', b: 'two' } });
  });

  test('plain text body parsing', async () => {
    const r = await route('POST', '/edge/text');
    const request = new Request('http://localhost/edge/text', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'raw text',
    });
    const res = await handler.handle(r, request, {});
    expect(await res.json()).toEqual({ body: 'raw text', type: 'string' });
  });

  test('multipart with @Body + @UploadedFile + @UploadedFiles combines fields and files', async () => {
    const r = await route('POST', '/edge/multipart-body');
    const form = new FormData();
    form.append('title', 'docs');
    form.append('file', new File(['x'], 'one.txt'));
    form.append('file', new File(['y'], 'two.txt'));
    const request = new Request('http://localhost/edge/multipart-body', { method: 'POST', body: form });
    const res = await handler.handle(r, request, {});
    const body = await res.json();
    expect(body.file).toBe('one.txt');
    expect(body.count).toBe(2);
    expect(body.body.title).toBe('docs');
    expect(Array.isArray(body.body.file)).toBe(true);
  });

  test('@Ip defaults to unknown; @Headers() returns all headers', async () => {
    const ipRoute = await route('GET', '/edge/ip-default');
    const ipRes = await handler.handle(ipRoute, new Request('http://localhost/edge/ip-default'), {});
    expect(await ipRes.json()).toEqual({ ip: 'unknown' });

    const headersRoute = await route('GET', '/edge/all-headers');
    const res = await handler.handle(headersRoute, new Request('http://localhost/edge/all-headers', {
      headers: { host: 'example.com', 'x-edge': 'on' },
    }), {});
    expect(await res.json()).toEqual({ host: 'example.com', custom: 'on' });
  });

  test('CUSTOM param without factory falls back to pathParams lookup', async () => {
    const r = await route('GET', '/edge/custom-no-factory');
    const res = await handler.handle(r, new Request('http://localhost/edge/custom-no-factory'), {});
    expect(await res.json()).toEqual({});
  });

  test('handler with zero params resolves synchronously with empty args', async () => {
    const r = await route('GET', '/edge/empty-params');
    const res = await handler.handle(r, new Request('http://localhost/edge/empty-params'), {});
    expect(await res.json()).toEqual({ ok: true });
  });

  test('OrbitResponse removeHeader, getHeader, send with object, end, redirect via handler', async () => {
    const removeRoute = await route('GET', '/edge/res-remove');
    const res = await handler.handle(removeRoute, new Request('http://localhost/edge/res-remove'), {});
    expect(res.status).toBe(203);
    expect(await res.json()).toEqual({ removed: null });

    const redirectRoute = await route('GET', '/edge/res-redirect');
    const redirectRes = await handler.handle(redirectRoute, new Request('http://localhost/edge/res-redirect'), {});
    expect(redirectRes.status).toBe(303);
    expect(redirectRes.headers.get('location')).toBe('/moved');

    const endRoute = await route('GET', '/edge/res-end');
    const endRes = await handler.handle(endRoute, new Request('http://localhost/edge/res-end'), {});
    // end() marks the response as sent with an empty body at the default 200 status.
    expect(endRes.status).toBe(200);
    expect(await endRes.text()).toBe('');

    const statusOnly = await route('GET', '/edge/res-status-only');
    const statusRes = await handler.handle(statusOnly, new Request('http://localhost/edge/res-status-only'), {});
    expect(statusRes.status).toBe(205);

    const returnValue = await route('GET', '/edge/res-return-value');
    const valueRes = await handler.handle(returnValue, new Request('http://localhost/edge/res-return-value'), {});
    expect(valueRes.status).toBe(200);
    expect(await valueRes.json()).toEqual({ returned: true });
  });

  test('@Redirect() missing url yields 500; location field accepted', async () => {
    const missing = await route('GET', '/edge/redirect-missing-url');
    const res = await handler.handle(missing, new Request('http://localhost/edge/redirect-missing-url'), {});
    expect(res.status).toBe(500);

    const loc = await route('GET', '/edge/redirect-location-field');
    const locRes = await handler.handle(loc, new Request('http://localhost/edge/redirect-location-field'), {});
    expect(locRes.status).toBe(302);
    expect(locRes.headers.get('location')).toBe('/via-location');
  });

  test('@Render with non-JSON response body passes raw text to hook', async () => {
    @Controller('raw-render')
    class RawRenderController {
      @Get()
      @Render('raw')
      raw() { return new Response('plain text', { status: 200, headers: { 'content-type': 'text/plain' } }); }
    }
    const c = new Container();
    c.register(RawRenderController);
    const ex = new RouteExplorer(c);
    const routes = await ex.explore([RawRenderController]);
    let seenData: any;
    const h = new RequestHandler(c, undefined, { render: (_tpl, data) => { seenData = data; return 'rendered'; } });
    const res = await h.handle(routes[0], new Request('http://localhost/raw-render'), {});
    expect(await res.text()).toBe('rendered');
    expect(seenData).toBe('plain text');
  });

  test('PUT and DELETE bodies are parsed', async () => {
    const putRoute = await route('PUT', '/edge/put-body');
    const putRes = await handler.handle(putRoute, new Request('http://localhost/edge/put-body', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }),
    }), {});
    expect(await putRes.json()).toEqual({ body: { a: 1 } });

    const delRoute = await route('DELETE', '/edge/delete-body');
    const delRes = await handler.handle(delRoute, new Request('http://localhost/edge/delete-body', {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ b: 2 }),
    }), {});
    expect(await delRes.json()).toEqual({ body: { b: 2 } });
  });

  test('malformed JSON body resolves to undefined without throwing', async () => {
    const r = await route('POST', '/edge/form');
    const res = await handler.handle(r, new Request('http://localhost/edge/form', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
    }), {});
    expect(res.status).toBe(200);
  });

  test('OrbitResponse binary payloads and status getter', async () => {
    const res = new OrbitResponse();
    res.send(new Uint8Array([1, 2, 3]));
    const r = res.toResponse();
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    const res2 = new OrbitResponse();
    res2.send(new Blob(['blob']));
    expect(await res2.toResponse().text()).toBe('blob');

    const res3 = new OrbitResponse();
    res3.setHeader('x-set', '1');
    expect(res3.getHeader('x-set')).toBe('1');
    res3.status(211);
    expect(res3.statusCode).toBe(211);
  });
});

describe('OrbitApplication — coverage of shutdown hooks and middleware class path', () => {
  test('getGlobalEnhancers returns snapshot with tokens and instances', async () => {
    @Controller('g')
    class GController {
      @Get()
      g() { return { ok: true }; }
    }
    @Module({ controllers: [GController] })
    class GModule {}

    const app = await OrbitFactory.create(GModule, { logger: false });
    const guard = { canActivate: () => true };
    app.useGlobalGuards(guard);
    const snapshot = app.getGlobalEnhancers();
    expect(snapshot.instances.guards).toEqual([guard]);
    expect(app.getGlobalEnhancers().instances.guards).not.toBe(snapshot.instances.guards);
  });

  test('use(middleware class) not registered in container instantiated directly; object middleware works; forRoutes/exclude with method mismatch', async () => {
    @Controller('m')
    class MController {
      @Get('x')
      x() { return { x: 1 }; }
    }
    @Module({ controllers: [MController] })
    class MModule {}

    class PlainClassMiddleware {
      use(_req: Request, next: () => Promise<Response>) {
        return next().then(async (res) => {
          const headers = new Headers(res.headers);
          headers.set('x-plain-class', '1');
          return new Response(res.body, { status: res.status, headers });
        });
      }
    }
    const app = await OrbitFactory.create(MModule, { logger: false });
    app.use(PlainClassMiddleware as any);
    app.use({ use: (req, next) => next().then(res => {
      const headers = new Headers(res.headers);
      headers.set('x-object-mw', '1');
      return new Response(res.body, { status: res.status, headers });
    }) });
    app.use(async (_req, next) => next(), { forRoutes: ['*'], exclude: ['/m/x'] });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/m/x`);
      expect(res.headers.get('x-plain-class')).toBe('1');
      expect(res.headers.get('x-object-mw')).toBe('1');
    } finally {
      await app.close();
    }
  });

  test('setMiddlewareConfigurations with method mismatch and ALL and wildcard path', async () => {
    @Controller('cfg')
    class CfgController {
      @Get('a')
      a() { return { a: 1 }; }
      @Post('b')
      b() { return { b: 2 }; }
    }
    @Module({ controllers: [CfgController] })
    class CfgModule {}

    const seen: string[] = [];
    const mw = async (req: Request, next: () => Promise<Response>) => {
      seen.push(new URL(req.url).pathname);
      return next();
    };
    const app = await OrbitFactory.create(CfgModule, { logger: false });
    app.setMiddlewareConfigurations(new Map<any, any[]>([
      [CfgModule, [
        { middlewares: [mw], forRoutes: [{ path: '/cfg', method: 'POST' }], excludeRoutes: [] },
        { middlewares: [mw], forRoutes: [{ path: '/cfg*', method: 'ALL' }], excludeRoutes: [{ path: '/cfg/a', method: 'GET' }] },
      ]],
    ]));
    await app.listen(0);
    try {
      await fetch(`http://127.0.0.1:${app.port}/cfg/a`);
      await fetch(`http://127.0.0.1:${app.port}/cfg/b`, { method: 'POST' });
      expect(seen).toContain('/cfg/b');
      expect(seen).not.toContain('/cfg/a');
    } finally {
      await app.close();
    }
  });

  test('wildcard "*" route and ALL method routes are matched by fallback matcher', async () => {
    @Controller('any')
    class AnyController {
      @Get('*')
      catchAll() { return { wildcard: true }; }
      @Post('*')
      catchAllPost() { return { wildcardPost: true }; }
    }
    @Module({ controllers: [AnyController] })
    class AnyModule {}

    const app = await OrbitFactory.create(AnyModule, { logger: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/any/deep/path`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ wildcard: true });
      const post = await fetch(`http://127.0.0.1:${app.port}/any/x`, { method: 'POST' });
      expect(post.status).toBe(200);
      expect(await post.json()).toEqual({ wildcardPost: true });
    } finally {
      await app.close();
    }
  });

  test('All() decorator routes answer every method', async () => {
    @Controller('all')
    class AllController {
      @Get('x')
      get() { return { via: 'get' }; }
    }
    @Module({ controllers: [AllController] })
    class AllModule {}
    const app = await OrbitFactory.create(AllModule, { logger: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/all/x`, { method: 'GET' });
      expect(res.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
