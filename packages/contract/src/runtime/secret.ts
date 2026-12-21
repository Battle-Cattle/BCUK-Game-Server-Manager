import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from './config-error.ts';

const REDACTED = '[redacted]';
const CREDENTIAL_NAME = /^[A-Za-z0-9_.-]+$/;

/** Holds a secret so that logging, JSON and string conversion can never print it. */
export class Secret {
  readonly #value: string;

  /**
   * @param value - The secret text.
   */
  constructor(value: string) {
    this.#value = value;
  }

  /**
   * @returns The secret text. Call only where it is used, never to log it.
   */
  reveal(): string {
    return this.#value;
  }

  /**
   * @returns The redaction marker.
   */
  toString(): string {
    return REDACTED;
  }

  /**
   * @returns The redaction marker.
   */
  toJSON(): string {
    return REDACTED;
  }

  /**
   * @returns The redaction marker, used by `util.inspect` and `console`.
   */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
}

/**
 * Reads a systemd credential (`LoadCredential=`), the way secrets reach a unit (ADR 0001 D9).
 * @param name - The credential's file name; letters, digits, `.`, `_` and `-` only.
 * @param env - The process environment, which names the directory in `CREDENTIALS_DIRECTORY`.
 * @returns The credential wrapped so it cannot be printed.
 * @throws {ConfigError} When the directory is unset, the name is invalid, or the file is missing or empty.
 */
export function readCredential(name: string, env: NodeJS.ProcessEnv): Secret {
  const dir = env['CREDENTIALS_DIRECTORY'];
  if (!CREDENTIAL_NAME.test(name) || name === '.' || name === '..') {
    throw new ConfigError([`credential "${name}": invalid name`]);
  }
  if (dir === undefined || dir === '') {
    throw new ConfigError([`credential "${name}": CREDENTIALS_DIRECTORY is not set`]);
  }
  let text: string;
  try {
    text = readFileSync(join(dir, name), 'utf8');
  } catch {
    throw new ConfigError([`credential "${name}": cannot be read from CREDENTIALS_DIRECTORY`]);
  }
  const value = text.replace(/\r?\n$/, '');
  if (value === '') {
    throw new ConfigError([`credential "${name}": is empty`]);
  }
  return new Secret(value);
}

/** Visible ASCII only: what can sit after `Bearer ` in an `Authorization` header and be read back exactly. */
const BEARER_TOKEN = /^[\x21-\x7e]+$/;

/**
 * The longest bearer credential accepted. The supervisor's interface refuses request headers over
 * 8 KiB in total, so a longer token (with `Authorization: Bearer ` and the other headers) could never
 * reach it intact; half of that budget is the most a token may take.
 */
export const MAX_BEARER_LENGTH = 4096;

/**
 * Reads a credential that travels as an `Authorization: Bearer` token, and refuses at startup one
 * the header cannot carry (whitespace, control or non-ASCII characters, or more than `MAX_BEARER_LENGTH` characters). Without this check a
 * service would start and then answer every request as unauthorised.
 * @param name - The credential's file name, as for `readCredential`.
 * @param env - The process environment.
 * @returns The credential wrapped so it cannot be printed.
 * @throws {ConfigError} As `readCredential`, or when the value is not a valid bearer token (the message names the credential, never its value).
 */
export function readBearerCredential(name: string, env: NodeJS.ProcessEnv): Secret {
  const secret = readCredential(name, env);
  const value = secret.reveal();
  if (!BEARER_TOKEN.test(value)) {
    throw new ConfigError([`credential "${name}": must be visible ASCII characters without whitespace (it travels in an Authorization header)`]);
  }
  if (value.length > MAX_BEARER_LENGTH) {
    throw new ConfigError([`credential "${name}": is longer than ${String(MAX_BEARER_LENGTH)} characters (it must fit in a request header)`]);
  }
  return secret;
}
