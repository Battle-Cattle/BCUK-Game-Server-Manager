import { pino, type DestinationStream, type Logger } from 'pino';

/** Keys whose values are never written to a log, wherever they appear one level down. */
const REDACT_PATHS = [
  '*.secret',
  '*.token',
  '*.password',
  '*.authorization',
  '*.cookie',
  'secret',
  'token',
  'password',
  'authorization',
  'cookie',
  'req.headers.authorization',
  'req.headers.cookie',
];

/**
 * Creates the service logger: pino JSON lines on stdout for journald, with secret keys redacted
 * (ADR 0001 D9). Use this, not `console`.
 * @param service - The service name added to every line.
 * @param level - The minimum level to write.
 * @param destination - Where to write; defaults to stdout. Tests pass a stream.
 * @returns The logger.
 */
export function createLogger(service: string, level: string, destination?: DestinationStream): Logger {
  return pino(
    { level, base: { service }, redact: { paths: REDACT_PATHS, censor: '[redacted]' } },
    destination,
  );
}

export type { Logger };
