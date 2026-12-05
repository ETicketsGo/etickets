import { ArgumentMetadata, HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import { ZodSchema } from 'zod';
import { AppException, ErrorCodes } from './errors';
import { MAX_ERROR_FIELDS, MAX_MESSAGES_PER_FIELD, payloadShapeViolation } from './request-limits';

/**
 * Validates request payloads against a Zod schema and surfaces failures in the
 * standard error envelope. Use as `@Body(new ZodValidationPipe(schema))`.
 *
 * Two bounds keep a hostile payload cheap (see common/request-limits.ts): the value's shape is
 * checked before the schema runs (the global guard already did this for bodies and queries;
 * this repeats it for params and for any caller outside HTTP), and a failure reports at most
 * MAX_ERROR_FIELDS fields with MAX_MESSAGES_PER_FIELD messages each, with `truncated: true`
 * when more were found.
 */
@Injectable()
export class ZodValidationPipe<T> implements PipeTransform {
  constructor(private readonly schema: ZodSchema<T>) {}

  transform(value: unknown, _metadata: ArgumentMetadata): T {
    const tooBig = payloadShapeViolation(value);
    if (tooBig) {
      throw new AppException(
        ErrorCodes.PAYLOAD_TOO_LARGE,
        `The request is too large: ${tooBig}.`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    const result = this.schema.safeParse(value);
    if (!result.success) {
      const details: Record<string, string[]> = {};
      let fields = 0;
      let truncated = false;
      for (const issue of result.error.issues) {
        const key = issue.path.join('.') || '_';
        if (!(key in details)) {
          if (fields >= MAX_ERROR_FIELDS) {
            truncated = true;
            continue;
          }
          details[key] = [];
          fields++;
        }
        if (details[key].length < MAX_MESSAGES_PER_FIELD) details[key].push(issue.message);
        else truncated = true;
      }
      throw new AppException(
        ErrorCodes.VALIDATION_FAILED,
        'The request failed validation.',
        HttpStatus.BAD_REQUEST,
        truncated ? { fields: details, truncated: true } : { fields: details },
      );
    }
    return result.data;
  }
}
