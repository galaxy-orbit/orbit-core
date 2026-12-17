// ValidationPipe and the Zod helpers live in @galaxy-stack/orbit-common (they
// only depend on HttpException and the pipe interfaces), so decorators and
// pipes can be imported from a single package. Re-exported here for core users.
export {
  ValidationPipe,
  ZodValidationPipe,
  createZodDto,
  type ZodSchema,
  type ValidationPipeOptions,
  type ValidationScope,
} from '@galaxy-stack/orbit-common';
export type { PipeTransform, ArgumentMetadata } from '@galaxy-stack/orbit-common';
