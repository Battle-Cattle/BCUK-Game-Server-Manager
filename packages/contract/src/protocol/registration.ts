import Type, { type Static } from 'typebox';
import { LaunchDefinitionSchema } from '../adapter/launch.ts';
import { NameSchema, SecretValueSchema, TextSchema } from './common.ts';

const MAX_RULES = 16;

/**
 * Console input and output rules as closed data (ADR 0005 section 5): the holder refuses matching
 * input (for example `/update apply --confirm`) and replaces what follows a prefix in output (for
 * example a pending device-login code) before it is persisted or streamed. There is no pattern language.
 */
export const ConsoleFilterSchema = Type.Object(
  {
    refuseInput: Type.Array(
      Type.Object({ match: Type.Union([Type.Literal('exact'), Type.Literal('prefix')]), text: TextSchema }, { additionalProperties: false }),
      { maxItems: MAX_RULES },
    ),
    redactOutput: Type.Array(Type.Object({ afterPrefix: TextSchema }, { additionalProperties: false }), { maxItems: MAX_RULES }),
  },
  { additionalProperties: false },
);
export type ConsoleFilter = Static<typeof ConsoleFilterSchema>;

/** The data a registration carries: the launch definition of #20 plus the console filter. Secrets travel beside it, once. */
export const RegistrationSchema = Type.Object(
  { definition: LaunchDefinitionSchema, consoleFilter: ConsoleFilterSchema },
  { additionalProperties: false },
);
export type Registration = Static<typeof RegistrationSchema>;

/** Secrets for the supervisor's own store (ADR 0005 choice 1), keyed by the name the probe's `secretId` uses. */
export const SecretsSchema = Type.Record(NameSchema, SecretValueSchema, { maxProperties: 8, additionalProperties: false });
