export const METADATA_KEYS = {
  INJECTABLE: 'orbit:injectable',
  CONTROLLER: 'orbit:controller',
  CONTROLLER_HOST: 'orbit:controller:host',
  MODULE: 'orbit:module',
  MODULE_GLOBAL: 'orbit:module:global',

  ROUTE_PATH: 'orbit:route:path',
  ROUTE_METHOD: 'orbit:route:method',
  ROUTE_HOST: 'orbit:route:host',

  PARAM_TYPES: 'design:paramtypes',
  RETURN_TYPE: 'design:returntype',
  ROUTE_PARAMS: 'orbit:route:params',

  INJECT_TOKEN: 'orbit:inject:token',
  PROPERTY_DEPS: 'orbit:inject:properties',
  SCOPE: 'orbit:scope',
  OPTIONAL: 'orbit:optional',
  OPTIONAL_PROPERTIES: 'orbit:optional:properties',

  MODULE_IMPORTS: 'orbit:module:imports',
  MODULE_CONTROLLERS: 'orbit:module:controllers',
  MODULE_PROVIDERS: 'orbit:module:providers',
  MODULE_EXPORTS: 'orbit:module:exports',

  GUARDS: 'orbit:guards',
  PIPES: 'orbit:pipes',
  INTERCEPTORS: 'orbit:interceptors',
  EXCEPTION_FILTERS: 'orbit:exception-filters',

  VERSION: 'versioning:version',
  SSE: 'orbit:sse',
  REDIRECT: 'orbit:redirect',
  RENDER: 'orbit:render',
  HTTP_CODE: 'orbit:http-code',
  HEADERS: 'orbit:headers',
} as const;

export type MetadataKey = typeof METADATA_KEYS[keyof typeof METADATA_KEYS];