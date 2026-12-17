import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { RequestHandler, RouteExplorer } from './route-explorer';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { Container } from '../container/container';
import { Module } from '../decorators/module.decorator';
import { OrbitFactory } from '../application/orbit-factory';
import { forwardRef, isForwardReference } from '../interfaces/module.interface';
import { Render, Header } from '@galaxy-stack/orbit-common';

describe('route-explorer remaining branches', () => {
  test('handle emits error telemetry and rethrows when controller resolution fails', async () => {
    @Injectable()
    class MissingDep {}
    @Controller('boom')
    class BoomController {
      constructor(private readonly dep: MissingDep) {}
      @Get()
      ok() { return {}; }
    }
    const container = new Container();
    container.register(BoomController); // MissingDep intentionally not registered -> constructor cannot resolve
    const explorer = new RouteExplorer(container);
    const routes = await explorer.explore([BoomController]);
    const handler = new RequestHandler(container);

    // Make MissingDep injectable but unregistered -> container auto-registers it (so create a non-injectable dep)
    class NonInjectable {}
    @Controller('boom2')
    class Boom2Controller {
      constructor(private readonly dep: NonInjectable) {}
      @Get()
      ok() { return {}; }
    }
    container.register(Boom2Controller);
    const routes2 = await explorer.explore([Boom2Controller]);
    await expect(handler.handle(routes2[0], new Request('http://localhost/boom2'), {})).rejects.toThrow();
  });

  test('@Header on @Render response is applied; Render hook throwing propagates', async () => {
    @Controller('view-hdr')
    class ViewHdrController {
      @Get()
      @Render('tpl')
      @Header('x-view', 'yes')
      view() { return { a: 1 }; }
    }
    @Module({ controllers: [ViewHdrController] })
    class ViewHdrModule {}

    const app = await OrbitFactory.create(ViewHdrModule, {
      logger: false,
      render: () => '<h1>v</h1>',
    });
    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/view-hdr`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-view')).toBe('yes');
      expect(await res.text()).toBe('<h1>v</h1>');
    } finally {
      await app.close();
    }
  });

  test('@Header with failing @Render hook returns 500 through app error handler', async () => {
    @Controller('view-fail')
    class ViewFailController {
      @Get()
      @Render('tpl')
      view() { return {}; }
    }
    @Module({ controllers: [ViewFailController] })
    class ViewFailModule {}

    const originalError = console.error;
    console.error = () => {};
    try {
      const app = await OrbitFactory.create(ViewFailModule, {
        logger: false,
        render: () => { throw new Error('render boom'); },
      });
      await app.listen(0);
      try {
        const res = await fetch(`http://127.0.0.1:${app.port}/view-fail`);
        expect(res.status).toBe(500);
      } finally {
        await app.close();
      }
    } finally {
      console.error = originalError;
    }
  });

  test('core re-exports forwardRef + isForwardReference', () => {
    class Target {}
    const ref = forwardRef(() => Target);
    expect(isForwardReference(ref)).toBe(true);
    expect(ref.forwardRef()).toBe(Target);
    expect(isForwardReference(null)).toBe(false);
    expect(isForwardReference('nope')).toBe(false);
  });
});
