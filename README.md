# @galaxy-stack/orbit-core

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-core.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-core)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-core
```
## Mô tả
Package cốt lõi của Orbit framework, cung cấp nền tảng cho toàn bộ hệ thống.

## Tính năng chính

### 1. Dependency Injection Container
- IoC container tự động resolve dependencies
- Hỗ trợ 3 scope: `DEFAULT` (singleton), `REQUEST`, `TRANSIENT`
- Sử dụng `reflect-metadata` để extract type từ constructor

```typescript
import { Injectable, Inject } from '@galaxy-stack/orbit-core';

@Injectable()
class UserService {
  constructor(
    @Inject('DATABASE') private db: Database
  ) {}
}
```

### 2. Module System
- Tổ chức code theo modules
- Hỗ trợ `imports`, `controllers`, `providers`, `exports`
- Dynamic modules với `forRoot()` và `forRootAsync()`: nhiều dynamic module cùng một class (`forRoot()` + `forFeature()`) compile độc lập; static module dedupe theo class, cùng một object `DynamicModule` chỉ compile một lần; `getAllModules()` liệt kê mọi instance đã compile
- **Ranh giới module (tùy chọn)**: `OrbitFactory.create(AppModule, { strictModuleBoundaries: true })` kiểm tra lúc compile rằng provider/controller chỉ inject token khai báo cục bộ, được export bởi imports (kể cả re-export gián tiếp), do module toàn cục cung cấp, token framework (`Container`, `REQUEST`, `APP_*`), hoặc `@Optional()`; mọi vi phạm gom vào `ModuleBoundaryError`. Mặc định `false`: một container dùng chung (một instance mỗi token)

```typescript
import { Module } from '@galaxy-stack/orbit-core';

@Module({
  imports: [DatabaseModule],
  controllers: [UserController],
  providers: [UserService],
  exports: [UserService],
})
class AppModule {}
```

### 3. Routing & Controllers
- Decorator-based routing: `@Controller()`, `@Get()`, `@Post()`, etc.
- Parameter decorators: `@Body()`, `@Query()`, `@Param()`, `@Headers()`
- Response handling tự động

```typescript
import { Controller, Get, Post, Body, Param } from '@galaxy-stack/orbit-core';

@Controller('users')
class UserController {
  @Get(':id')
  getUser(@Param('id') id: string) {
    return { id };
  }

  @Post()
  createUser(@Body() data: CreateUserDto) {
    return data;
  }
}
```

### 4. Pipeline System
- **Guards**: Kiểm tra authentication/authorization
- **Pipes**: Transform và validate request data
- **Interceptors**: Xử lý request/response
- **Exception Filters**: Xử lý lỗi

### 5. Middleware
- Global middleware qua `app.use()`
- Route-specific middleware
- Tích hợp với DI container

### 6. Lifecycle Hooks
- `OnModuleInit`: Sau khi module được khởi tạo
- `OnModuleDestroy`: Trước khi module bị hủy
- `OnApplicationBootstrap`: Sau khi app khởi động
- `OnApplicationShutdown`: Khi app shutdown

### 7. API Versioning
- Bật bằng `app.enableVersioning(options?)` (chainable; không tham số = URI với prefix `v`); router tự đăng ký và khớp route theo phiên bản
- Chiến lược: URI (`/v1/users`), Header (`X-API-Version: 1`), Media type (`Accept: application/json; version=2`), Custom (`extractor(request)`)
- `@Controller({ path, version })` hoặc `@Version()` cấp class; `@Version()` cấp method ghi đè; `@Version(['2','3'])` đăng ký nhiều phiên bản
- `defaultVersion` áp cho route không khai báo (URI: nâng lên `/v1/...`, path trần 404); `prefix: false` cho đoạn số trần (`/1/users`); `VERSION_NEUTRAL` giữ route không version
- Yêu cầu không gửi phiên bản không fallback về `defaultVersion`; phiên bản không khớp → 404
- Kết hợp được với Global Prefix và Host-based Routing (xem mục 8, 9): thứ tự ghép là **global prefix → tiền tố phiên bản URI → path controller → path method**; request phải khớp host, path, method và version

```typescript
import { OrbitFactory, Controller, Get, Version, VERSION_NEUTRAL } from '@galaxy-stack/orbit-core';

@Controller('users')
@Version('1')
class UserControllerV1 {}

@Controller('users')
@Version(['2', '3'])
class UserControllerV2 {}

@Controller('health')
@Version(VERSION_NEUTRAL)
class HealthController {
  @Get()
  check() { return { status: 'ok' }; }
}

const app = await OrbitFactory.create(AppModule);
app.enableVersioning(); // URI versioning: /v1/..., /v2/..., /v3/..., /health
await app.listen(3000);
```


### 8. Global Prefix
- `app.setGlobalPrefix(prefix, options?)` (chainable) gắn tiền tố cho mọi route; thứ tự ghép theo NestJS: **global prefix → tiền tố phiên bản URI → path controller → path method**
- Prefix được chuẩn hóa: tự thêm `/` đầu, bỏ `/` cuối (`'api'`, `'/api'`, `'api/'` tương đương)
- `options.exclude` giữ route không có prefix: chuỗi (mọi method) hoặc `{ path, method }` (`RequestMethod` / tên method / mảng / `RequestMethod.ALL`); path loại trừ khớp theo path controller đã khai báo (không gồm prefix và phiên bản)
- Chạy được cùng `enableVersioning()`: vd. `setGlobalPrefix('api')` + URI v1 cho `/api/v1/users`; route bị loại trừ có version vẫn ở `/v1/health`, route không version ở `/health`
- `getRoutes()` phản ánh prefix (route bị loại trừ giữ path gốc); middleware `forRoutes`/`exclude` khớp cả path có prefix lẫn path controller
- Truy vấn cho tooling: `getGlobalPrefix()` (chuỗi prefix hoặc `''`) và `getGlobalPrefixOptions()` (`{ exclude?: [...] }`, object rỗng khi chưa đặt)

```typescript
import { OrbitFactory, RequestMethod } from '@galaxy-stack/orbit-core';

const app = await OrbitFactory.create(AppModule);
app.setGlobalPrefix('api', {
  exclude: [
    'health',
    { path: 'metrics', method: RequestMethod.GET },
  ],
});
await app.listen(3000); // /api/users..., /health, GET /metrics
```

### 9. Host-based Routing
- `@Controller({ host })` áp cho mọi route của controller; `@Get({ path, host })` (và `@Post`/`@Put`/`@Patch`/`@Delete`/`@Head`/`@Options`/`@All`) áp cho riêng route và **thay thế** host của controller cho route đó
- `host` nhận chuỗi hoặc mảng chuỗi (mảng khớp khi **bất kỳ** mẫu nào khớp)
- Khớp header `Host` không phân biệt hoa thường, **bỏ qua port**; request không có `Host` fallback về hostname của URL
- Mẫu: chính xác `admin.example.com`; tham số `:sub.example.com` khớp **đúng một nhãn** (`acme.example.com` → `sub='acme'`, `a.b.example.com` không khớp); wildcard `*.example.com` khớp một hoặc nhiều nhãn con
- Route không khớp host sẽ rơi xuống candidate kế tiếp cùng path (kể cả route không ràng buộc host) hoặc trả `404`
- `@HostParam()` / `@HostParam('host')` → hostname đầy đủ; `@HostParam('hostname')` → header `Host` thô (có port); `@HostParam('sub')` → nhãn đã bắt bởi `:sub` (hoặc nhãn đầu tiên nếu không có mẫu)
- Kết hợp được với global prefix và API versioning: request phải khớp host, path, method và version

```typescript
import { Controller, Get, HostParam } from '@galaxy-stack/orbit-core';

@Controller({ path: 'admin', host: 'admin.example.com' })
class AdminController {
  @Get()
  dashboard() { return { area: 'admin' }; }
}

@Controller('tenants')
class TenantController {
  @Get({ path: 'stats', host: ':sub.example.com' })
  stats(@HostParam('sub') sub: string) { return { tenant: sub }; }

  @Get({ path: 'public', host: '*.example.com' })
  publicInfo() { return { ok: true }; }
}
```

### 10. Circular DI với `forwardRef()` & Property Injection
- Vòng tròn provider (constructor **hoặc** property): `@Inject(forwardRef(() => OtherService))` — cả hai provider resolve thành cùng instance singleton (`a.b === b && b.a === a`)
- Chạy được cả hai phía hoặc một phía, self-reference, vòng 3+ provider, alias `useExisting`, factory `inject: [forwardRef(...)]` và custom token
- Property injection: `@Inject(forwardRef(() => B)) b!: B` hoặc `@Inject()` trần (suy token từ `design:type`); `@Optional()` trên property để lại `undefined` khi thiếu
- Vòng lặp không có cạnh `forwardRef()` nào vẫn ném `Circular dependency detected: A -> B -> A`; `forwardRef()` nằm ngoài vòng lặp không làm vòng lặp resolvable
- `forwardRef` được export từ `@galaxy-stack/orbit-core` (chuẩn) và `@galaxy-stack/orbit-common` (cùng shape)
- `strictModuleBoundaries` mở `forwardRef` về target trước khi kiểm tra visibility và kiểm tra cả dependency inject qua property

```typescript
import { Inject, Injectable, Module, forwardRef } from '@galaxy-stack/orbit-core';

@Injectable()
class UserService {
  @Inject(forwardRef(() => PostService)) private posts!: PostService;
}

@Injectable()
class PostService {
  constructor(@Inject(forwardRef(() => UserService)) private users: UserService) {}
}

@Module({ imports: [forwardRef(() => PostModule)] })
class UserModule {}
```

### 11. Module Re-exports
- `@Module({ exports: [OtherModule] })` re-export **bắc cầu** mọi provider mà `OtherModule` export, nên consumer của module hiện tại inject được mà không cần import `OtherModule`
- Hỗ trợ class module tĩnh, object `DynamicModule` (`exports: [DynModule]` hoặc `exports: [DynModule.forRoot()]`), `forwardRef()` trong `exports`, trộn export riêng + module, và diamond import (vẫn một singleton)
- Provider không được export của module được re-export vẫn **riêng tư**; `strictModuleBoundaries` dùng cùng phép duyệt re-export nên provider re-export hợp lệ còn provider riêng tư vẫn báo `ModuleBoundaryError`
- Re-export không đổi container dùng chung: `exports` vẫn là metadata hiển thị (dùng cho boundary validation/global module), mỗi token vẫn một instance
- Helper: `normalizeExportEntry`, `normalizeExports`, `collectModuleExportedProviders`, `collectModuleExportedTokens`

```typescript
@Module({ providers: [CommonService], exports: [CommonService] })
class CommonModule {}

@Module({ imports: [CommonModule], exports: [CommonModule] }) // re-export bắc cầu
class CoreModule {}
```

### 12. Parameter Decorator Shorthand (NestJS v12) & Schema Metadata
- `@Body(pipe)`, `@Body({ pipes, schema })`, `@Body('field', pipe)`, `@Body(pipe, ...pipes)` và cùng dạng cho `@Query`, `@Param`, `@Headers`, `@UploadedFile`, `@UploadedFiles`, `createParamDecorator`
- Luật đối số: object `{ pipes?, schema? }` = options; chuỗi (hoặc `undefined`/`null`) = tên trường/dữ liệu; pipe class/instance = pipe; dạng tường minh `(data?, ...pipes)` vẫn chạy
- `schema` (Standard Schema / object kiểu Zod có `safeParse`) lưu vào `ParamMetadata.schema`; khi tham số không gắn pipe tường minh, pipeline tự chạy `ValidationPipe` cho nó; khi có pipe, pipe nhận `metadata.schema` và tự xác thực (không xác thực hai lần); `options.schema` tường minh trên pipe vẫn thắng
- `@Res({ passthrough: true })` được giữ tương thích NestJS; `@Res()` inject `OrbitResponse` (header/status buffered được gộp với response; trả `undefined` để gửi buffered response)
- Helper/type export: `isParameterDecoratorOptions`, `ParameterDecoratorOptions`, `ResponseDecoratorOptions`, `RouteOptions`

```typescript
@Post()
create(
  @Body({ pipes: [], schema: createUserSchema }) body: CreateUserDto,
  @Query('page', new DefaultValuePipe('1'), ParseIntPipe) page: number,
) {}
```

### 13. Application Helpers (DI, không phải route registration)
- `app.get(token, { strict? })` / `app.resolve(token, { strict? })`: resolve provider từ container (`await app.get(UserService)`); `strict` mặc định `true` và ném lỗi rõ ràng khi thiếu token, `{ strict: false }` trả `undefined`
- `app.getHttpServer()`: alias của `app.getServer()` — object HTTP server của `Bun.serve` (hoặc `null` trước `listen()`)
- **Không có** shortcut đăng ký route động `app.get(route, handler)` — `app.get(token)` là tra DI (giống helper DI của Nest), không phải method đăng ký HTTP
- Vẫn có `getContainer()`, `getRoutes()`, `getGlobalEnhancers()`, `getVersioningManager()`, `getVersioningOptions()`, `getGlobalPrefix()`, `getGlobalPrefixOptions()`

```typescript
const app = await OrbitFactory.create(AppModule);
const users = await app.get(UserService);          // throw nếu chưa đăng ký
const optional = await app.get('FEATURE_X', { strict: false }); // undefined nếu thiếu
const server = app.getHttpServer();                 // null trước listen()
```

### 14. NestJS Parity Exports (từ core & common)
- `HttpStatus` enum tương thích NestJS (`HttpStatus.OK`, `HttpStatus.CREATED`, `HttpStatus.I_AM_A_TEAPOT`, ...)
- Exception bổ sung: `RequestTimeoutException` (408), `PreconditionFailedException` (412), `ImATeapotException` (418), `MisdirectedException` (421), `LockedException` (423), `FailedDependencyException` (424), `HttpVersionNotSupportedException` (505), `IntrinsicException`
- `applyDecorators(...decorators)` gộp decorator class/method/property/parameter (tôn trọng replacement); `mixin(Class)` gắn `@Injectable()` + đặt tên duy nhất cho factory module động
- Tất cả export từ `@galaxy-stack/orbit-common` (định nghĩa chuẩn) và được `@galaxy-stack/orbit-core` re-export

### 15. Hot-path Performance
- **Cached param & HTTP metadata**: `RouteExplorer` cache `CachedParamInfo` (`paramCache`) và `@HttpCode`/`@Header`/`@Redirect`/`@Render` đã biên dịch (`httpMetaCache`) theo controller+method trong `WeakMap`; `ExecutionPipeline` cache guard/interceptor/filter/pipe metadata (`metaCache`)
- **Static route index**: `OrbitFactory` dựng `staticRouteIndex` (`Map<path, Map<method, route[]>>`) cho route tĩnh, dispatch bằng map lookup; route tham số/wildcard/`ALL` dùng `compiledRoutes` theo thứ tự đăng ký (kèm host/version filter)
- **Bỏ ALS khi không cần**: `handle()` chỉ mở `AsyncLocalStorage` request scope khi `container.hasRequestScopedProviders()` đúng (có provider `REQUEST`/`TRANSIENT` hoặc phụ thuộc `REQUEST`), route có enhancer (guard/pipe/interceptor/filter, kể cả global) hoặc có inline pipe ở tham số; app tĩnh không enhancer bỏ qua cấp phát store/Map cho mỗi request
- **Controller & response lazy**: controller singleton đã resolve được lấy đồng bộ qua `resolveIfReady()` (fallback `await resolve()`); `OrbitResponse` chỉ tạo khi handler có `@Res()` hoặc route có enhancer (guard/pipe/interceptor/filter); header map lazy
- **Fast path không enhancer**: khi không có guard/interceptor/filter/pipe (global hoặc local), pipeline chạy thẳng handler, bỏ qua dựng `ExecutionContext`
- **Lazy parsing & sync params**: query string, body, header và multipart chỉ được parse khi có tham số tương ứng; query parser nhanh (không dùng `URLSearchParams` cho trường hợp hợp lệ, fallback khi percent-encoding lỗi); tham số path/request resolve đồng bộ (`resolveParamsSync`); host matcher chỉ chạy khi app có route ràng buộc host
- **Telemetry gate**: `hasRequestTelemetryListeners()` kiểm tra trước; không có listener thì bỏ `Date.now()` và cấp phát object telemetry cho mỗi request
- **Response & streaming**: handler trả `Response` (kể cả `new Response(ReadableStream)` cho streaming) được giữ nguyên, không serialize lại; object/primitive được `JSON.stringify` trực tiếp, JSON response dùng chung một object `Headers` `Content-Type: application/json` (tránh tạo header mới mỗi request)
- **Đo lường**: A/B trước/sau trong `benchmarks/results/ab-notes.md`; số liệu công khai ở [Performance Benchmarks](https://galaxy-orbit-framework.vercel.app/guide/benchmark) và `benchmarks/`

## Cách sử dụng

```typescript
import { BunFactory, Module, Controller, Get } from '@galaxy-stack/orbit-core';

@Controller()
class AppController {
  @Get()
  hello() {
    return { message: 'Hello Orbit!' };
  }
}

@Module({
  controllers: [AppController],
})
class AppModule {}

const app = await BunFactory.create(AppModule);
await app.listen(3000);
```

## Luồng hoạt động

```
Request → Middleware → Guards → Pipes → Controller → Interceptors → Response
                                          ↓
                                    Service Layer
                                          ↓
                                    Repository/DB
```

## Package metadata & tree-shaking

- `sideEffects: ["./dist/index.js"]` — entry bundle import `reflect-metadata` nên được đánh dấu có side effect; phần còn lại tree-shake được.
- `keywords`, `author` (`Orbit Team`), `license: MIT`, `publishConfig.access: public` được khai báo cho npm.
- `forwardRef` import từ `@galaxy-stack/orbit-core` (chuẩn) hoặc `@galaxy-stack/orbit-common` (cùng shape); exception, `HttpStatus`, `ValidationPipe`/`ZodValidationPipe` và decorator tham số được định nghĩa ở common và re-export ở core.
