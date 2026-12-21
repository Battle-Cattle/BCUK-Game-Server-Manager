import Type, { type Static } from 'typebox';
import { MAX_TEXT, ProtocolVersionSchema } from './common.ts';

/** The closed error set. A client acts on the code, never on the message. */
export const ERROR_CODES = [
  'bad-request',
  'unauthorized',
  'too-large',
  'rate-limited',
  'unknown-server',
  'unknown-operation',
  'conflict',
  'busy',
  'refused',
  'timeout',
  'not-implemented',
  'unsupported-version',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** An error body. The message is fixed text written by the supervisor and never carries a secret or a request value. */
export const ErrorResponseSchema = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.Enum(ERROR_CODES),
        message: Type.String({ maxLength: MAX_TEXT }),
        /** Set on `unsupported-version`: the versions the supervisor speaks, so the client can report them. */
        supported: Type.Optional(ProtocolVersionSchema),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type ErrorResponse = Static<typeof ErrorResponseSchema>;
