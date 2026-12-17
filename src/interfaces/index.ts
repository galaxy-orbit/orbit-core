import 'reflect-metadata';

// Core owns the DI/module provider shapes (it has additional helpers such as
// Scope, ClassProvider, ...). Shared execution contracts (CanActivate,
// ExecutionContext, ArgumentsHost, NestMiddleware, lifecycle hooks,
// RequestMethod) come from @galaxy-stack/orbit-common so every package sees
// the exact same symbols.
export * from './type.interface';
export * from './provider.interface';
export * from './module.interface';

export { RequestMethod } from '@galaxy-stack/orbit-common';
