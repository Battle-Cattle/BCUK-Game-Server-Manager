import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { Registration } from '../src/index.ts';
import { REFUSALS, definitionHash, spawnSpec, type Policy } from '../src/launch/index.ts';

const policy: Policy = {
  runtimes: { node: process.execPath },
  environment: ['VALUE', 'OTHER'],
  caps: { memoryMb: 100, tasks: 10, cpuWeight: 50, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const registration: Registration = {
  definition: {
    executable: 'node',
    arguments: ['a', 'b'],
    workingDirectory: 'alpha',
    environment: { VALUE: '1', OTHER: '2' },
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
    stop: { kind: 'none' },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
  directories: { install: '/srv/gsm/servers/alpha', data: '/srv/gsm/servers/alpha' },
};
/**
 * The registration with part of its definition replaced.
 * @param change - The fields to replace.
 * @returns A changed copy.
 */
const changed = (change: Partial<Registration['definition']>): Registration => ({ ...registration, definition: { ...registration.definition, ...change } });

/**
 * The same data with every object's keys in the opposite order.
 * @param value - JSON data.
 * @returns A reordered copy.
 */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => reversed(item));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, member]) => [key, reversed(member)]),
  );
}

describe('definitionHash', () => {
  it('is 64 hex characters and ignores key order', () => {
    expect(definitionHash(registration)).toMatch(/^[0-9a-f]{64}$/u);
    expect(definitionHash(reversed(registration) as Registration)).toBe(definitionHash(registration));
  });

  it('ignores a property that is present but undefined', () => {
    expect(definitionHash(changed({ limits: { memoryMb: undefined } }))).toBe(definitionHash(registration));
  });

  it.each<[string, Registration]>([
    ['executable', changed({ executable: 'java' })],
    ['argument order', changed({ arguments: ['b', 'a'] })],
    ['argument split', changed({ arguments: ['a,b'] })],
    ['working directory', changed({ workingDirectory: 'beta' })],
    ['environment value', changed({ environment: { VALUE: '1', OTHER: '3' } })],
    ['removed environment variable', changed({ environment: { VALUE: '1' } })],
    ['renamed environment variable', changed({ environment: { VALUE: '1', RENAMED: '2' } })],
    ['limits', changed({ limits: { memoryMb: 1 } })],
    ['ports', changed({ ports: [{ name: 'game', protocol: 'tcp', purpose: 'game', exposure: 'public', default: 1 }] })],
    ['readiness', changed({ readiness: { kind: 'log-line', pattern: 'ready', anchored: true, timeoutMs: 60_000 } })],
    ['stop', changed({ stop: { kind: 'signal', signal: 'SIGINT', timeoutMs: 1 } })],
    ['restart codes', changed({ expectedRestartExitCodes: [1] })],
    ['pre-start action', changed({ preStart: { kind: 'copy-staged-files', from: 'a', to: 'b' } })],
    ['probe', changed({ probe: { kind: 'http-json', port: 'p', request: '/', extractor: 'number-field', requestTimeoutMs: 1, maxAgeMs: 1, cacheAllowanceMs: 0 } })],
    ['console input rule', { ...registration, consoleFilter: { refuseInput: [{ match: 'exact', text: 'x' }], redactOutput: [] } }],
    ['console output rule', { ...registration, consoleFilter: { refuseInput: [], redactOutput: [{ afterPrefix: 'x' }] } }],
  ])('changes with the %s', (_name, other) => {
    expect(definitionHash(other)).not.toBe(definitionHash(registration));
  });
});

describe('spawnSpec', () => {
  it('passes shell metacharacters to a real process as plain data', () => {
    const values = ['$(echo no)', '`id`', '; exit 3', '&& false', '| cat', '> out', '*', '$HOME', 'a b', '"\'', 'line\nbreak'];
    const script = 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1), value: process.env.VALUE, home: process.env.HOME }))';
    const result = spawnSpec(changed({ arguments: ['-e', script, '--', ...values], environment: { VALUE: values.join(' ') } }), policy);
    if (!result.ok) throw new Error(result.reason);
    const { executable, args, environment, shell } = result.spec;
    const child = spawnSync(executable, args, { env: environment, shell, encoding: 'utf8' });
    expect(child.status).toBe(0);
    // No HOME: the child got only the definition's environment.
    expect(JSON.parse(child.stdout)).toEqual({ args: values, value: values.join(' ') });
  });

  it('gives the registry path, the relative directory and copies of the data', () => {
    const result = spawnSpec(registration, policy);
    expect(result).toEqual({
      ok: true,
      spec: { executable: process.execPath, args: ['a', 'b'], environment: { VALUE: '1', OTHER: '2' }, workingDirectory: 'alpha', shell: false },
    });
    if (result.ok) expect(result.spec.args).not.toBe(registration.definition.arguments);
  });

  it('gives no specification for a registration the policy refuses', () => {
    expect(spawnSpec(changed({ executable: 'java' }), policy)).toEqual({ ok: false, reason: REFUSALS.runtime });
    expect(spawnSpec({}, policy)).toEqual({ ok: false, reason: REFUSALS.schema });
  });
});
