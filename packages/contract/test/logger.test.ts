import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/runtime/index.ts';
import { PROTOCOL_VERSION } from '../src/index.ts';

describe('createLogger', () => {
  it('writes JSON lines with the service name and redacts secret keys', () => {
    const lines: string[] = [];
    const log = createLogger('svc', 'info', { write: (line: string) => void lines.push(line) });
    log.info({ token: 'abc', nested: { password: 'p', ok: 1 } }, 'hello');
    log.debug('hidden by level');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry).toMatchObject({ service: 'svc', msg: 'hello', token: '[redacted]' });
    expect(entry['nested']).toEqual({ password: '[redacted]', ok: 1 });
  });
});

describe('PROTOCOL_VERSION', () => {
  it('starts at 1.0', () => {
    expect(PROTOCOL_VERSION).toEqual({ major: 1, minor: 0 });
  });
});
