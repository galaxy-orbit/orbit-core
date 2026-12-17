import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { MiddlewareConsumerImpl } from './middleware-consumer';
import { Controller } from '../decorators/controller.decorator';
import { Get, Post } from '../decorators/http-methods.decorator';

describe('MiddlewareConsumerImpl', () => {
  test('apply().forRoutes() records configuration', () => {
    const consumer = new MiddlewareConsumerImpl();
    const mw = (req: any, next: any) => next();
    consumer.apply(mw).forRoutes('/users', { path: '/admin', method: 'GET' });

    const configs = consumer.getConfigurations();
    expect(configs).toHaveLength(1);
    expect(configs[0].middlewares).toContain(mw);
    expect(configs[0].forRoutes).toEqual([
      { path: '/users' },
      { path: '/admin', method: 'GET' },
    ]);
  });

  test('apply().exclude() records exclude patterns before forRoutes', () => {
    const consumer = new MiddlewareConsumerImpl();
    const mw = (req: any, next: any) => next();
    consumer.apply(mw).exclude('/health').forRoutes('*');

    const configs = consumer.getConfigurations();
    expect(configs[0].excludeRoutes).toEqual([{ path: '/health' }]);
    expect(configs[0].forRoutes).toEqual([{ path: '/*' }]);
  });

  test('chaining multiple apply() calls creates separate configurations', () => {
    const consumer = new MiddlewareConsumerImpl();
    const mwA = (req: any, next: any) => next();
    const mwB = (req: any, next: any) => next();

    consumer.apply(mwA).forRoutes('/a');
    consumer.apply(mwB).forRoutes('/b');

    const configs = consumer.getConfigurations();
    expect(configs).toHaveLength(2);
    expect(configs[0].forRoutes[0].path).toBe('/a');
    expect(configs[1].forRoutes[0].path).toBe('/b');
  });

  test('array of routes is flattened', () => {
    const consumer = new MiddlewareConsumerImpl();
    const mw = (req: any, next: any) => next();
    consumer.apply(mw).forRoutes('/x', ['/y', 'POST'] as any);
    const configs = consumer.getConfigurations();
    // nested arrays are flattened, each element normalized independently
    // and paths always start with '/'.
    expect(configs[0].forRoutes).toEqual([
      { path: '/x' },
      { path: '/y' },
      { path: '/POST' },
    ]);
  });
});

describe('MiddlewareConsumerImpl — path normalization', () => {
  const mw = async (_req: Request, next: () => Promise<Response>) => next();

  test('string routes gain a leading slash', () => {
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw).forRoutes('users', 'users/me', 'users/*', '/already');
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([
      { path: '/users' },
      { path: '/users/me' },
      { path: '/users/*' },
      { path: '/already' },
    ]);
  });

  test('controller classes produce /<controllerPath>', () => {
    @Controller('users')
    class UsersController {}
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw).forRoutes(UsersController);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '/users' }]);
  });

  test('no-prefix controller expands decorated routes with leading slash', () => {
    @Controller()
    class RootController {
      @Get('alpha') a() {}
      @Post() root() {}
    }
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw).forRoutes(RootController);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '/alpha' }, { path: '/' }]);
  });

  test('controller with no prefix and no routes yields wildcard *', () => {
    class EmptyController {}
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw).forRoutes(EmptyController);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '*' }]);
  });

  test('object route paths normalized; wildcard and method preserved; exclude keeps methods', () => {
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw)
      .exclude({ path: 'users/private', method: 'get' })
      .forRoutes({ path: 'users/*', method: ['get', 'post'] } as any);
    const cfg = consumer.getConfigurations()[0];
    expect(cfg.forRoutes).toEqual([{ path: '/users/*', method: ['GET', 'POST'] }]);
    expect(cfg.excludeRoutes).toEqual([{ path: '/users/private', method: 'GET' }]);
  });

  test('empty string/undefined paths default to /', () => {
    const consumer = new MiddlewareConsumerImpl();
    consumer.apply(mw).forRoutes('', { path: undefined } as any);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '/' }, { path: '/' }]);
  });
});
