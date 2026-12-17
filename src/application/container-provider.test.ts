import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory } from './orbit-factory';
import { OrbitApplication } from './orbit-factory';
import { Module } from '../decorators/module.decorator';
import { Controller } from '../decorators/controller.decorator';
import { Get } from '../decorators/http-methods.decorator';
import { Injectable } from '../decorators/injectable.decorator';
import { Inject } from '../decorators/inject.decorator';
import { Container } from '../container/container';
import { Reflector } from '../metadata/reflection';

@Injectable()
class ContainerAwareService {
  constructor(@Inject(Container) public readonly container: Container) {}
}

@Injectable()
class ReflectorAwareService {
  constructor(public readonly reflector: Reflector) {}
}

@Injectable()
class GuardUsingReflector {
  constructor(public readonly reflector: Reflector) {}
  canActivate() {
    return true;
  }
}

@Controller('di-check')
class DiCheckController {
  constructor(
    @Inject(Container) private readonly container: Container,
    private readonly service: ContainerAwareService,
  ) {}

  @Get()
  check() {
    return {
      sameContainer: this.container === this.service.container,
      hasProvidersMap: this.container.providersMap instanceof Map,
    };
  }
}

@Module({
  controllers: [DiCheckController],
  providers: [ContainerAwareService, ReflectorAwareService, GuardUsingReflector],
})
class DiCheckModule {}

describe('OrbitFactory DI wiring', () => {
  test('@Inject(Container) resolves to the app container instance', async () => {
    const app = await OrbitFactory.create(DiCheckModule, { logger: false });
    const container = app.getContainer();

    const service = await container.resolve(ContainerAwareService);
    expect(service.container).toBe(container);

    const controller = await container.resolve(DiCheckController);
    expect((controller as any).container).toBe(container);

    // Container itself resolves to the same instance (singleton).
    expect(await container.resolve(Container)).toBe(container);
  });

  test('the OrbitApplication instance is registered for DI (used by non-HTTP handlers)', async () => {
    const app = await OrbitFactory.create(DiCheckModule, { logger: false });
    const container = app.getContainer();

    expect(container.has(OrbitApplication)).toBe(true);
    expect(await container.resolve(OrbitApplication)).toBe(app);
    expect(container.get(OrbitApplication)).toBe(app);

    await app.close();
  });

  test('GET route receives the same container through DI', async () => {
    const app = await OrbitFactory.create(DiCheckModule, { logger: false });
    await app.listen(0);
    try {
      const res = await fetch(`http://localhost:${app.port}/di-check`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sameContainer: true, hasProvidersMap: true });
    } finally {
      await app.close();
    }
  });

  test('Reflector resolves via DI as a singleton', async () => {
    const app = await OrbitFactory.create(DiCheckModule, { logger: false });
    const container = app.getContainer();

    const first = await container.resolve(Reflector);
    const second = await container.resolve(Reflector);
    expect(first).toBeInstanceOf(Reflector);
    expect(first).toBe(second);

    const service = await container.resolve(ReflectorAwareService);
    expect(service.reflector).toBe(first);
  });
});
