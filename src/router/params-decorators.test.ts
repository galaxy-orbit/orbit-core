import { describe, test, expect, beforeEach } from 'bun:test';
import 'reflect-metadata';
import { RouteExplorer, RequestHandler, OrbitResponse } from './route-explorer';
import { Controller, Get, Post, Injectable } from '../decorators';
import { Container } from '../container/container';
import {
  Body, Param, Query, Req, Res, Response as ResAlias, Session, UploadedFile, UploadedFiles,
  HostParam, Ip, Headers, createParamDecorator, ParseIntPipe, DefaultValuePipe, BadRequestException,
  Redirect, Render, Header, HttpCode, UseInterceptors, FileInterceptor,
} from '@galaxy-stack/orbit-common';
import { OrbitFactory } from '../application/orbit-factory';
import { Module } from '../decorators/module.decorator';

const CurrentUser = createParamDecorator((data: any, ctx: any) => {
  const request = ctx.switchToHttp().getRequest();
  const user = request.user;
  return data ? user?.[data] : user;
});

@Injectable()
@Controller('params')
class ParamsController {
  @Get('user/:id')
  user(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any, @CurrentUser('name') name: string) {
    return { id, idType: typeof id, user, name };
  }

  @Get('query')
  query(@Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number, @Query('limit') limit?: string) {
    return { page, limit };
  }

  @Get('host')
  host(@HostParam() host: string, @HostParam('sub') sub: string, @HostParam('hostname') hostname: string) {
    return { host, sub, hostname };
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('avatar'))
  async upload(@UploadedFile() file: File, @UploadedFile('avatar') avatar: File, @UploadedFiles() files: File[]) {
    return {
      name: file?.name,
      avatarName: avatar?.name,
      size: file?.size,
      count: files.length,
    };
  }

  @Post('upload-many')
  uploadMany(@UploadedFiles('docs') docs: File[]) {
    return { names: docs.map(d => d.name) };
  }

  @Post('upload-json')
  uploadJson(@UploadedFile('file') file: any) {
    return { name: file?.name };
  }

  @Get('session')
  session(@Session() session: any) {
    session.visits = (session.visits || 0) + 1;
    return { visits: session.visits };
  }

  @Get('ip')
  ip(@Ip() ip: string, @Headers('x-test') test: string) {
    return { ip, test };
  }

  @Get('res')
  res(@Res() res: OrbitResponse, @Req() request: Request) {
    res.status(201);
    res.header('x-custom', 'yes');
    res.json({ from: 'res', url: request.url });
  }

  @Get('res-direct')
  resDirect(@Res() res: OrbitResponse) {
    return new Response(JSON.stringify({ direct: true }), {
      status: 202,
      headers: { 'Content-Type': 'application/json', 'x-direct': '1' },
    });
  }

  @Get('res-alias')
  resAlias(@Res() res: any, @ResAlias() res2: any) {
    return { same: res === res2, hasJson: typeof res.json === 'function' };
  }

  @Get('res-empty')
  resEmpty(@Res() res: OrbitResponse) {
    // Handler declares @Res() but returns undefined without sending.
  }

  @Get('redirect-static')
  @Redirect('/new-location', 301)
  @Header('x-redirect', 'static')
  redirectStatic() {
    return { ignored: true };
  }

  @Get('redirect-dynamic')
  @Redirect()
  redirectDynamic() {
    return { url: '/dynamic-target', statusCode: 307 };
  }

  @Get('redirect-string')
  @Redirect()
  redirectString() {
    return '/string-target';
  }

  @Get('render')
  @Render('home')
  renderView() {
    return { title: 'Orbit' };
  }
}

function makeHandler(container: Container, options: any = {}) {
  return new RequestHandler(container, undefined, options);
}

describe('RequestHandler — full parameter decorator resolution', () => {
  let container: Container;
  let explorer: RouteExplorer;
  let handler: RequestHandler;

  beforeEach(() => {
    container = new Container();
    container.register(ParamsController);
    explorer = new RouteExplorer(container);
    handler = makeHandler(container);
  });

  const route = async (method: string, path: string) => {
    const routes = await explorer.explore([ParamsController]);
    const found = routes.find(r => r.method === method && r.path === path);
    if (!found) throw new Error(`Route ${method} ${path} not found`);
    return found;
  };

  test('inline pipe parses @Param through ParseIntPipe', async () => {
    const r = await route('GET', '/params/user/:id');
    const request = new Request('http://localhost/params/user/42');
    (request as any).user = { id: 7, name: 'Ada' };

    const response = await handler.handle(r, request, { id: '42' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 42,
      idType: 'number',
      user: { id: 7, name: 'Ada' },
      name: 'Ada',
    });
  });

  test('inline pipe rejects invalid @Param with 400', async () => {
    const r = await route('GET', '/params/user/:id');
    const request = new Request('http://localhost/params/user/not-a-number');

    const response = await handler.handle(r, request, { id: 'not-a-number' });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.statusCode).toBe(400);
    expect(body.message).toContain('numeric string');
  });

  test('multiple inline pipes apply left-to-right (DefaultValuePipe then ParseIntPipe)', async () => {
    const r = await route('GET', '/params/query');
    const request = new Request('http://localhost/params/query?limit=5');

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ page: 1, limit: '5' });

    const bad = await handler.handle(r, new Request('http://localhost/params/query?page=abc'), {});
    expect(bad.status).toBe(400);
  });

  test('@HostParam resolves host and subdomain label', async () => {
    const r = await route('GET', '/params/host');
    const request = new Request('http://admin.example.com/params/host');

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      host: 'admin.example.com',
      sub: 'admin',
      hostname: 'admin.example.com',
    });
  });

  test('@UploadedFile and @UploadedFiles parse multipart/form-data lazily', async () => {
    const r = await route('POST', '/params/upload');
    const form = new FormData();
    form.append('avatar', new File(['hello'], 'me.png', { type: 'image/png' }));
    form.append('other', new File(['x'], 'extra.txt', { type: 'text/plain' }));
    const request = new Request('http://localhost/params/upload', { method: 'POST', body: form });

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name: 'me.png',
      avatarName: 'me.png',
      size: 5,
      count: 2,
    });
  });

  test('@UploadedFiles("docs") returns only files for the named field', async () => {
    const r = await route('POST', '/params/upload-many');
    const form = new FormData();
    form.append('docs', new File(['a'], 'a.txt'));
    form.append('docs', new File(['b'], 'b.txt'));
    form.append('other', new File(['c'], 'c.txt'));
    const request = new Request('http://localhost/params/upload-many', { method: 'POST', body: form });

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ names: ['a.txt', 'b.txt'] });
  });

  test('@UploadedFile without multipart body resolves undefined without throwing', async () => {
    const r = await route('POST', '/params/upload-json');
    const request = new Request('http://localhost/params/upload-json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 1 }),
    });

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(200);
    // undefined optional file is omitted by JSON.stringify
    expect(await response.json()).toEqual({});
  });

  test('@Session returns a per-request session object shared between params', async () => {
    const r = await route('GET', '/params/session');
    const request = new Request('http://localhost/params/session');

    const first = await handler.handle(r, request, {});
    expect(await first.json()).toEqual({ visits: 1 });

    // Same request object -> same session
    const second = await handler.handle(r, request, {});
    expect(await second.json()).toEqual({ visits: 2 });

    // New request -> fresh session
    const third = await handler.handle(r, new Request('http://localhost/params/session'), {});
    expect(await third.json()).toEqual({ visits: 1 });
  });

  test('@Session prefers an existing request.session object', async () => {
    const r = await route('GET', '/params/session');
    const request = new Request('http://localhost/params/session');
    (request as any).session = { visits: 41 };

    const response = await handler.handle(r, request, {});
    expect(await response.json()).toEqual({ visits: 42 });
  });

  test('@Ip and @Headers resolve from request headers', async () => {
    const r = await route('GET', '/params/ip');
    const request = new Request('http://localhost/params/ip', {
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8', 'x-test': 'ok' },
    });

    const response = await handler.handle(r, request, {});
    expect(await response.json()).toEqual({ ip: '1.2.3.4', test: 'ok' });
  });

  test('@Res() sends buffered OrbitResponse when handler returns undefined', async () => {
    const r = await route('GET', '/params/res');
    const request = new Request('http://localhost/params/res');

    const response = await handler.handle(r, request, {});
    expect(response.status).toBe(201);
    expect(response.headers.get('x-custom')).toBe('yes');
    expect(await response.json()).toEqual({ from: 'res', url: 'http://localhost/params/res' });
  });

  test('@Res() returning a Response directly wins (no double send)', async () => {
    const r = await route('GET', '/params/res-direct');
    const response = await handler.handle(r, new Request('http://localhost/params/res-direct'), {});

    expect(response.status).toBe(202);
    expect(response.headers.get('x-direct')).toBe('1');
    expect(await response.json()).toEqual({ direct: true });
  });

  test('@Res and @Response aliases receive the same OrbitResponse controller', async () => {
    const r = await route('GET', '/params/res-alias');
    const response = await handler.handle(r, new Request('http://localhost/params/res-alias'), {});

    expect(await response.json()).toEqual({ same: true, hasJson: true });
  });

  test('@Res() returning undefined without sending yields 204', async () => {
    const r = await route('GET', '/params/res-empty');
    const response = await handler.handle(r, new Request('http://localhost/params/res-empty'), {});
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });

  test('@Redirect static url returns status + Location and keeps @Header', async () => {
    const r = await route('GET', '/params/redirect-static');
    const response = await handler.handle(r, new Request('http://localhost/params/redirect-static'), {});

    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('/new-location');
    expect(response.headers.get('x-redirect')).toBe('static');
  });

  test('@Redirect() with empty url uses handler return { url, statusCode }', async () => {
    const r = await route('GET', '/params/redirect-dynamic');
    const response = await handler.handle(r, new Request('http://localhost/params/redirect-dynamic'), {});

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/dynamic-target');
  });

  test('@Redirect() accepts a URL string return value', async () => {
    const r = await route('GET', '/params/redirect-string');
    const response = await handler.handle(r, new Request('http://localhost/params/redirect-string'), {});

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/string-target');
  });

  test('@Render without a render hook returns 501 with a clear message', async () => {
    const r = await route('GET', '/params/render');
    const response = await handler.handle(r, new Request('http://localhost/params/render'), {});

    expect(response.status).toBe(501);
    const body = await response.json();
    expect(body.statusCode).toBe(501);
    expect(body.template).toBe('home');
    expect(body.message).toContain('Render is not configured');
  });

  test('@Render uses the configured render hook and sends HTML', async () => {
    const renderHandler = new RequestHandler(container, undefined, {
      render: (template, data) => `<h1>${template}:${data.title}</h1>`,
    });
    const r = await route('GET', '/params/render');
    const response = await renderHandler.handle(r, new Request('http://localhost/params/render'), {});

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toBe('<h1>home:Orbit</h1>');
  });

  test('@Render hook may return a Response directly', async () => {
    const renderHandler = new RequestHandler(container, undefined, {
      render: (_template, data) => new Response(JSON.stringify({ view: data }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'x-render': 'response' },
      }),
    });
    const r = await route('GET', '/params/render');
    const response = await renderHandler.handle(r, new Request('http://localhost/params/render'), {});
    expect(response.status).toBe(200);
    expect(response.headers.get('x-render')).toBe('response');
    expect(await response.json()).toEqual({ view: { title: 'Orbit' } });
  });

  test('OrbitResponse controller helpers (status/header/json/send/redirect)', async () => {
    const res = new OrbitResponse();
    res.status(202).header('x-a', '1').json({ ok: true });
    const r1 = res.toResponse();
    expect(r1.status).toBe(202);
    expect(r1.headers.get('x-a')).toBe('1');
    expect(await r1.json()).toEqual({ ok: true });

    const res2 = new OrbitResponse();
    res2.send('plain text');
    const r2 = res2.toResponse();
    expect(await r2.text()).toBe('plain text');

    const res3 = new OrbitResponse();
    res3.redirect('/x', 303);
    const r3 = res3.toResponse();
    expect(r3.status).toBe(303);
    expect(r3.headers.get('location')).toBe('/x');
  });
});

describe('OrbitFactory @Render option end-to-end', () => {
  test('render hook configured on OrbitFactory.create is used for @Render routes', async () => {
    @Controller('views')
    class ViewController {
      @Get('page')
      @Render('page')
      page() { return { label: 'hello' }; }
    }
    @Module({ controllers: [ViewController] })
    class ViewModule {}

    const app = await OrbitFactory.create(ViewModule, {
      logger: false,
      render: (template, data) => `<p>${template}:${data.label}</p>`,
    });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/views/page`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(await res.text()).toBe('<p>page:hello</p>');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      await app.close();
    }
  });

  test('render hook returning Response works via HTTP', async () => {
    @Controller('views')
    class ViewController {
      @Get('raw')
      @Render('raw')
      raw() { return { x: 1 }; }
    }
    @Module({ controllers: [ViewController] })
    class ViewModule {}

    const app = await OrbitFactory.create(ViewModule, {
      logger: false,
      render: (template, data) => new Response(JSON.stringify({ template, data }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/views/raw`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ template: 'raw', data: { x: 1 } });
    } finally {
      await app.close();
    }
  });

  test('@Redirect works end-to-end through OrbitFactory', async () => {
    @Controller('old')
    class OldController {
      @Get()
      @Redirect('/new', 308)
      go() { return {}; }
    }
    @Module({ controllers: [OldController] })
    class OldModule {}

    const app = await OrbitFactory.create(OldModule, { logger: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/old`, { redirect: 'manual' });
      expect(res.status).toBe(308);
      expect(res.headers.get('location')).toBe('/new');
    } finally {
      await app.close();
    }
  });
});
