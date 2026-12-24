import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REFUSALS, loadPolicy, validateRegistration, type Policy, type Refusal } from '../src/launch/index.ts';

const policy: Policy = {
  runtimes: { java: '/usr/lib/jvm/bin/java' },
  environment: ['TZ'],
  caps: { memoryMb: 100, tasks: 10, cpuWeight: 50, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const port = { name: 'rcon', protocol: 'tcp', purpose: 'management', exposure: 'loopback', default: 25575 };
const probe = { kind: 'http-json', port: 'rcon', request: '/players', extractor: 'number-field', requestTimeoutMs: 200, maxAgeMs: 300, cacheAllowanceMs: 0 };
const definition = {
  executable: 'java',
  arguments: ['-jar', 'server.jar'],
  workingDirectory: 'alpha',
  environment: { TZ: 'UTC' },
  limits: { memoryMb: 100, tasks: 10, cpuWeight: 50 },
  ports: [port],
  readiness: { kind: 'port-listening', port: 'rcon', timeoutMs: 60_000 },
  stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 1000 },
  expectedRestartExitCodes: [],
  preStart: { kind: 'none' },
  probe,
};
const consoleFilter = { refuseInput: [], redactOutput: [] };
const directories = { install: '/srv/gsm/servers/alpha', data: '/srv/gsm/servers/alpha' };
const refusal = (change: object, rules: Policy = policy): Refusal | undefined => {
  const result = validateRegistration({ definition: { ...definition, ...change }, consoleFilter, directories }, rules);
  return result.ok ? undefined : result.reason;
};

describe('validateRegistration', () => {
  it('refuses two jobs, or two options of a job, with one name', () => {
    const job = {
      name: 'download',
      toolId: 'downloader',
      arguments: [],
      options: [{ name: 'force', arguments: ['--force'] }],
      workingDirectory: 'alpha',
      environment: {},
      limits: {},
      timeoutMs: 1000,
      consoleCommands: [],
      redactOutput: [],
    };
    const rules = { ...policy, tools: { directory: '/var/lib/gsm-tools', ownerUid: 990 } };
    const check = (jobs: unknown): unknown => validateRegistration({ definition, consoleFilter, directories, jobs }, rules);
    expect(check([job, { ...job, name: 'bootstrap' }])).toMatchObject({ ok: true });
    expect(check([job, { ...job, toolId: 'other' }])).toEqual({ ok: false, reason: REFUSALS.duplicateJob });
    expect(check([{ ...job, options: [...job.options, { name: 'force', arguments: [] }] }])).toEqual({ ok: false, reason: REFUSALS.duplicateJob });
    expect(validateRegistration({ definition, consoleFilter, directories, jobs: [job] }, policy)).toEqual({ ok: false, reason: REFUSALS.noToolRegistry });
  });

  it.each(['', '/', 'alpha', '/srv/../etc', '/srv/./alpha', '/srv//alpha', '/srv/alpha/', '/srv/a\0'])('refuses the directory root %j', (path) => {
    for (const roots of [{ ...directories, install: path }, { ...directories, data: path }]) {
      expect(validateRegistration({ definition, consoleFilter, directories: roots }, policy)).toEqual({ ok: false, reason: REFUSALS.schema });
    }
  });

  it('accepts a definition at every cap, with limits omitted, and with no probe', () => {
    expect(refusal({})).toBeUndefined();
    expect(refusal({ limits: {} })).toBeUndefined();
    expect(refusal({ probe: { kind: 'none' }, stop: { kind: 'none' }, ports: [], readiness: { kind: 'log-line', pattern: '(a+)+$', anchored: true, timeoutMs: 60_000 } })).toBeUndefined();
    expect(refusal({ arguments: Array.from({ length: 256 }, () => 'a'.repeat(1024)) })).toBeUndefined();
  });

  it.each([
    [{ limits: { memoryMb: 101 } }, REFUSALS.limits],
    [{ limits: { tasks: 11 } }, REFUSALS.limits],
    [{ limits: { cpuWeight: 51 } }, REFUSALS.limits],
    [{ stop: { kind: 'signal', signal: 'SIGTERM', timeoutMs: 1001 } }, REFUSALS.stopTimeout],
    [{ stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 1001 } }, REFUSALS.stopTimeout],
    [{ probe: { ...probe, requestTimeoutMs: 201 } }, REFUSALS.probeTiming],
    [{ probe: { ...probe, maxAgeMs: 301 } }, REFUSALS.probeTiming],
    [{ probe: { ...probe, cacheAllowanceMs: 41, verifiedBy: 't' } }, REFUSALS.probeTiming],
    [{ arguments: Array.from({ length: 257 }, () => 'a') }, REFUSALS.schema],
    [{ arguments: ['a'.repeat(1025)] }, REFUSALS.schema],
    [{ ports: [port, { ...port, protocol: 'udp' }] }, REFUSALS.duplicatePort],
    [{ readiness: { kind: 'port-listening', port: 'query', timeoutMs: 60_000 } }, REFUSALS.readinessPort],
    [{ readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 900_001 } }, REFUSALS.startupTimeout],
    [{ probe: { ...probe, port: 'query' } }, REFUSALS.probePort],
    [{ ports: [{ ...port, exposure: 'public' }] }, REFUSALS.probePort],
    [{ ports: [{ ...port, protocol: 'udp' }] }, REFUSALS.probePort],
    [{ ports: [{ ...port, purpose: 'game' }] }, REFUSALS.probePort],
    [{ probe: { ...probe, cacheAllowanceMs: 1 } }, REFUSALS.probeUnverified],
    [{ probe: { ...probe, cacheBypassRequest: '/fresh' } }, REFUSALS.probeUnverified],
    [{ environment: { PATH: '/tmp' } }, REFUSALS.environment],
    [{ executable: 'node' }, REFUSALS.runtime],
    [{ executable: 'constructor' }, REFUSALS.runtime],
    [{ executable: '/usr/bin/java' }, REFUSALS.schema],
    [{ executable: 'bin/java' }, REFUSALS.schema],
    [{ executable: '.' }, REFUSALS.schema],
    [{ executable: '..' }, REFUSALS.schema],
    [{ stop: { kind: 'stdin-command', command: 'stop\nop someone', timeoutMs: 1 } }, REFUSALS.schema],
    [{ stop: { kind: 'stdin-command', command: 'stop\r', timeoutMs: 1 } }, REFUSALS.schema],
    [{ workingDirectory: '../beta' }, REFUSALS.schema],
    [{ workingDirectory: '/srv' }, REFUSALS.schema],
    [{ workingDirectory: 'a\n/../../etc' }, REFUSALS.schema],
    [{ workingDirectory: 'dir\n../x' }, REFUSALS.schema],
    [{ workingDirectory: 'dir\r../x' }, REFUSALS.schema],
    // A line separator is allowed in a name, but must not hide a later ".." from the check.
    [{ workingDirectory: 'a\u2028/../etc' }, REFUSALS.schema],
    [{ preStart: { kind: 'copy-staged-files', from: 'staged/../..', to: 'live' } }, REFUSALS.schema],
    [{ preStart: { kind: 'copy-staged-files', from: 'staged', to: 'a\n/..' } }, REFUSALS.schema],
  ])('refuses %j', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });

  it('accepts a verified allowance at its cap and a verified bypass', () => {
    expect(refusal({ probe: { ...probe, cacheAllowanceMs: 40, verifiedBy: 'test' } })).toBeUndefined();
    expect(refusal({ probe: { ...probe, cacheBypassRequest: '/fresh', verifiedBy: 'test' } })).toBeUndefined();
  });

  it('refuses data that is not a registration, and allows no environment by default', () => {
    expect(validateRegistration({ definition }, policy)).toEqual({ ok: false, reason: REFUSALS.schema });
    expect(refusal({}, { ...policy, environment: [] })).toBe(REFUSALS.environment);
  });
});

describe('loadPolicy', () => {
  const uid = process.getuid?.() ?? 0;
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-policy-'));
    path = join(dir, 'policy.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (text: string): void => {
    writeFileSync(path, text);
    chmodSync(path, 0o644);
  };
  const load = (owner = uid): Policy => loadPolicy(path, owner);

  it('fills in the defaults, allowing no runtime and no environment name', () => {
    write('{}');
    expect(load()).toEqual({
      runtimes: {},
      environment: [],
      caps: { memoryMb: 8192, tasks: 1024, cpuWeight: 1000, stopTimeoutMs: 600000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 30000, probeMaxAgeMs: 600000, probeCacheAllowanceMs: 600000, holdMs: 600_000 },
    });
  });

  it('keeps configured values beside the remaining defaults', () => {
    write(JSON.stringify({ runtimes: { java: '/opt/java' }, environment: ['TZ'], caps: { memoryMb: 1 } }));
    expect(load()).toMatchObject({ runtimes: { java: '/opt/java' }, environment: ['TZ'], caps: { memoryMb: 1, tasks: 1024 } });
    write('{"caps":{"probeCacheAllowanceMs":0}}');
    expect(load().caps.probeCacheAllowanceMs).toBe(0);
  });

  it.each([
    ['text that is not JSON', 'secret-value', /not valid JSON/],
    ['an array', '[]', /not a JSON object/],
    ['an unknown field', '{"runtime":{}}', /schema/],
    ['an unknown cap', '{"caps":{"memory":1}}', /schema/],
    ['a zero cap', '{"caps":{"tasks":0}}', /schema/],
    ['a time cap no timer can hold', '{"caps":{"stopTimeoutMs":2147483648}}', /schema/],
    ['a CPU weight cap the kernel cannot apply', '{"caps":{"cpuWeight":10001}}', /schema/],
    ['the root as a runtime', '{"runtimes":{"java":"/"}}', /schema/],
    ['a directory as a runtime', '{"runtimes":{"java":"/usr/bin/"}}', /schema/],
    ['a relative runtime path', '{"runtimes":{"java":"bin/java"}}', /schema/],
    ['a runtime path with ".."', '{"runtimes":{"java":"/opt/../java"}}', /schema/],
    ['a runtime named ".."', '{"runtimes":{"..":"/opt/java"}}', /schema/],
    ['a bad environment name', '{"environment":["A=B"]}', /schema/],
    ['more than the size limit', `{}${' '.repeat(70_000)}`, /too large/],
  ])('refuses %s', (_name, text, problem) => {
    write(text);
    expect(() => load()).toThrow(problem);
    expect(() => load()).not.toThrow(/secret-value/);
  });

  it('refuses a missing file, another owner, a writable file, a link, a directory and a FIFO', () => {
    expect(() => load()).toThrow(/GSM_POLICY_PATH: the policy file cannot be opened/);
    write('{}');
    expect(() => load(uid === 1 ? 2 : 1)).toThrow(/owned/);
    for (const mode of [0o664, 0o646]) {
      chmodSync(path, mode);
      expect(() => load()).toThrow(/writable/);
    }
    chmodSync(path, 0o600);
    const link = join(dir, 'link.json');
    symlinkSync(path, link);
    expect(() => loadPolicy(link, uid)).toThrow(/cannot be opened/);
    expect(() => loadPolicy(dir, uid)).toThrow(/regular file/);
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    expect(() => loadPolicy(fifo, uid)).toThrow(/regular file/);
  });
});
