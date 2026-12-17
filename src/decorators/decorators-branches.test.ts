import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { Controller } from './controller.decorator';
import { Reflector } from '../metadata/reflection';
import { Module, Global } from './module.decorator';
import { METADATA_KEYS } from '../metadata/constants';
import { MiddlewareConsumerImpl } from '../middleware/middleware-consumer';

describe('core decorators — branch coverage', () => {
  test('Controller with options object sets path/host metadata', () => {
    @Controller({ path: 'admin', host: 'admin.example.com' })
    class AdminController {}

    @Controller({})
    class EmptyOptionsController {}

    expect(Reflector.getControllerPath(AdminController)).toBe('admin');
    expect(Reflect.getMetadata(METADATA_KEYS.CONTROLLER_HOST, AdminController)).toBe('admin.example.com');
    expect(Reflector.getControllerPath(EmptyOptionsController)).toBe('');
    expect(Reflect.getMetadata(METADATA_KEYS.CONTROLLER_HOST, EmptyOptionsController)).toBeUndefined();
  });

  test('Module with no providers/controllers/exports defaults to empty arrays; Global() writes metadata', () => {
    @Module({})
    class BareModule {}
    @Global()
    class GlobalOnly {}

    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_IMPORTS, BareModule)).toEqual([]);
    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_CONTROLLERS, BareModule)).toEqual([]);
    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_PROVIDERS, BareModule)).toEqual([]);
    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_EXPORTS, BareModule)).toEqual([]);
    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_GLOBAL, BareModule)).toBeUndefined();
    expect(Reflect.getMetadata(METADATA_KEYS.MODULE_GLOBAL, GlobalOnly)).toBe(true);
  });

  test('MiddlewareConsumer: controller with object metadata path; controller returning non-string path falls back to routes', () => {
    // Manually write object-shaped controller metadata (legacy path)
    class ObjectPathController {}
    Reflect.defineMetadata(METADATA_KEYS.CONTROLLER, { path: 'legacy' }, ObjectPathController);
    const consumer = new MiddlewareConsumerImpl();
    const mw = async (_r: Request, n: () => Promise<Response>) => n();
    consumer.apply(mw).forRoutes(ObjectPathController);
    expect(consumer.getConfigurations()[0].forRoutes).toEqual([{ path: '/legacy' }]);

    // path empty and no route metadata -> '/'
    class NoPrefixEmpty {}
    Reflect.defineMetadata(METADATA_KEYS.CONTROLLER, '', NoPrefixEmpty);
    consumer.apply(mw).forRoutes(NoPrefixEmpty);
    expect(consumer.getConfigurations()[1].forRoutes).toEqual([{ path: '*' }]);
  });
});
