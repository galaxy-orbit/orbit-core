import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigModule, registerAs } from './config.module';
import { ConfigService } from './config.service';
import { CONFIG_OPTIONS, CONFIGURATION_TOKEN } from './config.interface';
import { Container } from '../container/container';
import { OrbitFactory } from '../application/orbit-factory';
import { Module } from '../decorators/module.decorator';

describe('ConfigModule.forRoot', () => {
  test('registers CONFIG_OPTIONS and CONFIGURATION_TOKEN providers with defaults', async () => {
    const dyn = ConfigModule.forRoot();
    expect(dyn.module).toBe(ConfigModule);
    expect(dyn.global).toBe(false);
    expect(dyn.exports).toEqual([ConfigService, CONFIGURATION_TOKEN]);
    expect(dyn.providers?.length).toBe(3);

    const container = new Container();
    container.registerMany(dyn.providers as any[]);
    const options = await container.resolve(CONFIG_OPTIONS);
    expect(options).toEqual({});
    const config = await container.resolve<any>(CONFIGURATION_TOKEN);
    expect(config).toHaveProperty('PATH');
  });

  test('isGlobal maps to dynamic module global flag', () => {
    expect(ConfigModule.forRoot({ isGlobal: true }).global).toBe(true);
    expect(ConfigModule.forRoot({ isGlobal: false }).global).toBe(false);
  });

  test('loads env file, expands variables, runs loaders, validate and zod validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-config-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, [
      '# comment',
      'ORBIT_TEST_HOST=localhost',
      'ORBIT_TEST_PORT=3000',
      'QUOTED="quoted value"',
      "SINGLE='single value'",
      'BROKEN_LINE',
      'EMPTY=',
      'ORBIT_SELF=hello',
      'ORBIT_EXPAND=${ORBIT_SELF}-world',
      'UNKNOWN_EXPAND=${DOES_NOT_EXIST_XYZ}',
    ].join('\n'));

    try {
      const dyn = ConfigModule.forRoot({
        envFilePath: envPath,
        ignoreEnvVars: true,
        expandVariables: true,
        load: [
          () => ({ LOADED_SYNC: 'sync' }),
          async () => ({ LOADED_ASYNC: 'async' }),
        ],
        validate: (config) => ({ ...config, VALIDATED: true }),
        validationSchema: {
          parse: (config: any) => ({ ...config, ZOD_PARSED: true }),
        },
      });

      const container = new Container();
      container.registerMany(dyn.providers as any[]);
      const config = await container.resolve<any>(CONFIGURATION_TOKEN);
      expect(config.ORBIT_TEST_HOST).toBe('localhost');
      expect(config.ORBIT_TEST_PORT).toBe('3000');
      expect(config.QUOTED).toBe('quoted value');
      expect(config.SINGLE).toBe('single value');
      expect(config.BROKEN_LINE).toBeUndefined();
      expect(config.ORBIT_EXPAND).toBe('hello-world');
      expect(config.UNKNOWN_EXPAND).toBe('');
      expect(config.LOADED_SYNC).toBe('sync');
      expect(config.LOADED_ASYNC).toBe('async');
      expect(config.VALIDATED).toBe(true);
      expect(config.ZOD_PARSED).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('envFilePath accepts array and ignores missing files; ignoreEnvFile skips file', async () => {
    const container = new Container();
    const dyn = ConfigModule.forRoot({
      envFilePath: ['/definitely/missing/.env'],
      ignoreEnvVars: true,
    });
    container.registerMany(dyn.providers as any[]);
    const config = await container.resolve<any>(CONFIGURATION_TOKEN);
    expect(config).toEqual({});

    const container2 = new Container();
    const dyn2 = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true });
    container2.registerMany(dyn2.providers as any[]);
    expect(await container2.resolve<any>(CONFIGURATION_TOKEN)).toEqual({});
  });

  test('validationSchema safeParse failure throws descriptive error; parse function variant works', async () => {
    const container = new Container();
    const dyn = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      validationSchema: {
        safeParse: () => ({ success: false, error: { issues: [{ path: ['PORT'], message: 'Required' }] } }),
      },
    });
    container.registerMany(dyn.providers as any[]);
    await expect(container.resolve(CONFIGURATION_TOKEN)).rejects.toThrow(/Configuration validation failed: PORT: Required/);

    const container2 = new Container();
    const dyn2 = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      validationSchema: {
        safeParse: () => ({ success: false, error: { errors: [{ path: ['OLD'], message: 'legacy' }] } }),
      },
    });
    container2.registerMany(dyn2.providers as any[]);
    await expect(container2.resolve(CONFIGURATION_TOKEN)).rejects.toThrow(/OLD: legacy/);

    const container3 = new Container();
    const dyn3 = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      validationSchema: { safeParse: () => ({ success: false }) },
    });
    container3.registerMany(dyn3.providers as any[]);
    await expect(container3.resolve(CONFIGURATION_TOKEN)).rejects.toThrow(/Configuration validation failed/);
  });

  test('validationSchema without parse/safeParse returns config unchanged', async () => {
    const container = new Container();
    const dyn = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      validationSchema: {},
      load: [() => ({ A: 1 })],
    });
    container.registerMany(dyn.providers as any[]);
    expect(await container.resolve<any>(CONFIGURATION_TOKEN)).toEqual({ A: 1 });
  });

  test('forFeature provides and exports a factory token', async () => {
    const dyn = ConfigModule.forFeature(() => ({ feature: true }));
    expect(dyn.module).toBe(ConfigModule);
    expect(dyn.exports).toHaveLength(1);
    const container = new Container();
    container.registerMany(dyn.providers as any[]);
    expect(await container.resolve<any>(dyn.exports![0] as any)).toEqual({ feature: true });
  });

  test('ConfigModule.forRoot integrates with OrbitFactory and ConfigService', async () => {
    @Module({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ APP_NAME: 'orbit-test' })] })] })
    class AppModule {}

    const app = await OrbitFactory.create(AppModule, { logger: false });
    const service = await app.getContainer().resolve(ConfigService);
    expect(service.get<string>('APP_NAME')).toBe('orbit-test');
    expect(service.getOrThrow('PATH')).toBeTruthy();
  });

  test('registerAs attaches KEY to factory', () => {
    const factory = registerAs('database', () => ({ host: 'localhost' }));
    expect(factory.KEY).toBe('database');
    expect(factory()).toEqual({ host: 'localhost' });
  });
});
