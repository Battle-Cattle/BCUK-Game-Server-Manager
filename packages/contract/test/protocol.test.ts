import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  ErrorResponseSchema,
  FIELD_MINORS,
  OPERATIONS,
  OPERATION_NAMES,
  PROTOCOL_VERSION,
  ProtocolVersionSchema,
  availableOperations,
  formatProtocol,
  isOperationAvailable,
  parseProtocol,
  stripNewerFields,
  type OperationName,
} from '../src/index.ts';

const directories = { install: '/srv/gsm/servers/alpha', data: '/srv/gsm/servers/alpha' };
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
const launch = {
  executable: 'java',
  arguments: ['-jar', 'server.jar'],
  workingDirectory: 'alpha',
  environment: {},
  limits: {},
  ports: [],
  readiness: { kind: 'log-line', pattern: 'Done', anchored: false, timeoutMs: 60_000 },
  stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 30000 },
  expectedRestartExitCodes: [],
  preStart: { kind: 'none' },
  probe: { kind: 'none' },
};
const valid: Record<OperationName, unknown> = {
  registerDefinition: { serverId: 'alpha', registrationId: '11111111-1111-4111-8111-111111111111', actor, registration: { definition: launch, consoleFilter: { refuseInput: [], redactOutput: [] }, directories } },
  removeDefinition: { serverId: 'alpha', registrationId: '11111111-1111-4111-8111-111111111111', actor },
  start: { serverId: 'alpha', actor },
  gracefulStop: { serverId: 'alpha', actor },
  restart: { serverId: 'alpha', actor },
  requestForceKill: { serverId: 'alpha', actor },
  confirmForceKill: { serverId: 'alpha', actor, confirmation: 'tok', reason: 'stuck' },
  sendConsoleInput: { serverId: 'alpha', actor, text: 'say hi' },
  getState: { serverId: 'alpha' },
  listStates: {},
  streamEvents: { serverId: 'alpha' },
  streamConsole: { serverId: 'alpha' },
  setInactivityPolicy: { serverId: 'alpha', actor, policy: { enabled: false, graceMinutes: 10, recovery: { kind: 'report-only' } } },
  getInactivityState: { serverId: 'alpha' },
  health: {},
  'inactivity.hold': { serverId: 'alpha', actor, registrationId: '11111111-1111-4111-8111-111111111111', reason: 'backup', ttlMs: 30000 },
  runJob: { serverId: 'alpha', actor, job: 'download', options: ['force'] },
  getJob: { serverId: 'alpha', jobId: 'job-1' },
  sendJobInput: { serverId: 'alpha', actor, jobId: 'job-1', text: '/auth login device' },
  streamJob: { serverId: 'alpha', actor, jobId: 'job-1' },
};
const ok = (name: OperationName, request: unknown): boolean => Value.Check(OPERATIONS[name].request, request);

describe('operation set', () => {
  it('is the 15 operations of ADR 0002 plus the hold and the four of jobs', () => {
    expect(OPERATION_NAMES).toHaveLength(20);
    expect(Object.keys(valid).sort()).toEqual([...OPERATION_NAMES].sort());
  });

  describe.each(OPERATION_NAMES)('%s', (name) => {
    it('accepts a valid request', () => {
      expect(ok(name, valid[name])).toBe(true);
    });
    it('refuses an unknown field and a wrong type', () => {
      expect(ok(name, { ...(valid[name] as object), extra: 1 })).toBe(false);
      expect(ok(name, 'x')).toBe(false);
    });
    it('refuses a bad server ID and an over-long one', () => {
      const request = valid[name] as Record<string, unknown>;
      if (!('serverId' in request)) return;
      expect(ok(name, { ...request, serverId: 'Bad_ID' })).toBe(false);
      expect(ok(name, { ...request, serverId: 'a'.repeat(41) })).toBe(false);
      expect(ok(name, { ...request, serverId: 5 })).toBe(false);
    });
    it('refuses an over-long string in every bounded field, nested ones included', () => {
      const request = valid[name] as Record<string, unknown>;
      const long = 'x'.repeat(5000);
      const bounded = ['reason', 'text', 'confirmation', 'job', 'jobId'].filter((key) => key in request);
      for (const key of bounded) expect(ok(name, { ...request, [key]: long })).toBe(false);
      if ('actor' in request) {
        for (const key of ['userId', 'role', 'requestId']) expect(ok(name, { ...request, actor: { ...actor, [key]: long } })).toBe(false);
      }
      if ('arguments' in request) expect(ok(name, { ...request, arguments: [long] })).toBe(false);
      if ('options' in request) expect(ok(name, { ...request, options: [long] })).toBe(false);
    });
  });
});

describe('registration bounds', () => {
  const registered = (consoleFilter: unknown): boolean => ok('registerDefinition', { ...(valid.registerDefinition as object), registration: { definition: launch, consoleFilter, directories } });
  const long = 'x'.repeat(5000);
  it('refuses an over-long console filter text, prefix or rule list', () => {
    expect(registered({ refuseInput: [{ match: 'exact', text: long }], redactOutput: [] })).toBe(false);
    expect(registered({ refuseInput: [], redactOutput: [{ afterPrefix: long }] })).toBe(false);
    expect(registered({ refuseInput: Array.from({ length: 17 }, () => ({ match: 'exact', text: 'a' })), redactOutput: [] })).toBe(false);
    expect(registered({ refuseInput: [{ match: 'exact', text: 'a' }], redactOutput: [{ afterPrefix: 'code: ' }] })).toBe(true);
  });
  it('refuses an over-long secret value', () => {
    expect(ok('registerDefinition', { ...(valid.registerDefinition as object), secrets: { probe: long } })).toBe(false);
  });
});

describe('jobs', () => {
  const job = {
    name: 'download',
    toolId: 'downloader',
    arguments: ['--download'],
    options: [{ name: 'force', arguments: ['--force'] }],
    workingDirectory: 'alpha',
    environment: {},
    limits: {},
    timeoutMs: 60000,
    consoleCommands: ['/auth login device'],
    redactOutput: [{ afterPrefix: 'code: ' }],
  };
  const registered = (jobs: unknown): boolean =>
    ok('registerDefinition', { ...(valid.registerDefinition as object), registration: { definition: launch, consoleFilter: { refuseInput: [], redactOutput: [] }, directories, jobs } });

  it('travel in a registration, with a closed shape', () => {
    expect(registered([job])).toBe(true);
    expect(registered([{ ...job, command: 'sh -c x' }])).toBe(false);
    expect(registered([{ ...job, toolId: '/bin/sh' }])).toBe(false);
    expect(registered([{ ...job, workingDirectory: '../x' }])).toBe(false);
    expect(registered([{ ...job, timeoutMs: 3_600_001 }])).toBe(false);
    expect(registered([{ ...job, consoleCommands: ['a\nb'] }])).toBe(false);
    expect(registered(Array.from({ length: 9 }, () => job))).toBe(false);
  });

  it('are picked by name, each option once, and input is one line', () => {
    expect(ok('runJob', { serverId: 'alpha', actor, job: 'download' })).toBe(true);
    expect(ok('runJob', { serverId: 'alpha', actor, job: 'download', options: ['force', 'force'] })).toBe(false);
    expect(ok('runJob', { serverId: 'alpha', actor, job: 'download', options: ['--force'] })).toBe(false);
    expect(ok('sendJobInput', { ...(valid.sendJobInput as object), text: 'a\nb' })).toBe(false);
    expect(ok('getJob', { serverId: 'alpha', jobId: '../x' })).toBe(false);
  });

  it('report each outcome, and only a completed one has an exit code', () => {
    const report = { serverId: 'alpha', jobId: 'job-1', job: 'download', startedAt: '2026-12-23T00:00:00Z' };
    const has = (outcome: unknown): boolean => Value.Check(OPERATIONS.getJob.response, { ...report, outcome });
    for (const state of ['running', 'failed', 'timed-out', 'unknown']) {
      expect(has({ state })).toBe(true);
      expect(has({ state, exitCode: 0 })).toBe(false);
    }
    expect(has({ state: 'completed', exitCode: 0 })).toBe(true);
    expect(has({ state: 'completed' })).toBe(false);
  });
});

describe('launch definition bounds in a registration', () => {
  const long = 'x'.repeat(5000);
  const withLaunch = (change: object): boolean => ok('registerDefinition', { ...(valid.registerDefinition as object), registration: { definition: { ...launch, ...change }, consoleFilter: { refuseInput: [], redactOutput: [] }, directories } });
  it('refuses over-long or over-many launch values', () => {
    expect(withLaunch({ arguments: [long] })).toBe(false);
    expect(withLaunch({ arguments: Array.from({ length: 257 }, () => 'a') })).toBe(false);
    expect(withLaunch({ environment: { KEY: long } })).toBe(false);
    expect(withLaunch({ environment: { ['K'.repeat(200)]: 'v' } })).toBe(false);
    expect(withLaunch({ workingDirectory: long })).toBe(false);
    expect(withLaunch({ executable: 'j'.repeat(300) })).toBe(false);
    expect(withLaunch({ readiness: { kind: 'log-line', pattern: long, anchored: false, timeoutMs: 60_000 } })).toBe(false);
    expect(withLaunch({ stop: { kind: 'stdin-command', command: long, timeoutMs: 1000 } })).toBe(false);
    expect(withLaunch({ probe: { kind: 'http-json', port: 'query', request: long, extractor: 'number-field', requestTimeoutMs: 1, maxAgeMs: 1, cacheAllowanceMs: 0 } })).toBe(false);
    expect(withLaunch({ arguments: ['a'.repeat(1024)] })).toBe(true);
  });
});

describe('applyUpdate', () => {
  it('is accepted on start and restart, and a request without it is valid', () => {
    for (const name of ['start', 'restart'] as const) {
      expect(ok(name, { ...(valid[name] as object), applyUpdate: true })).toBe(true);
      expect(ok(name, valid[name])).toBe(true);
      expect(ok(name, { ...(valid[name] as object), applyUpdate: 'yes' })).toBe(false);
      expect(ok(name, { ...(valid[name] as object), applyUpdate: false })).toBe(false);
    }
  });
  it('is refused on every other operation', () => {
    for (const name of OPERATION_NAMES.filter((n) => n !== 'start' && n !== 'restart')) {
      expect(ok(name, { ...(valid[name] as object), applyUpdate: true })).toBe(false);
    }
  });
});

describe('no command string, no echoed secret', () => {
  it('refuses a command, shell or path field on every operation', () => {
    for (const name of OPERATION_NAMES) {
      // Each value has the type the field would have, so only the field itself can be what is refused.
      const forbidden = { command: 'rm -rf /', shell: 'sh', cmd: 'rm', path: '/tmp/x', executable: 'java', toolId: 'downloader', arguments: ['--x'], environment: { KEY: 'v' }, timeoutMs: 60000, workingDirectory: 'alpha', limits: { memoryMb: 128 } };
      for (const [field, value] of Object.entries(forbidden)) {
        expect(ok(name, { ...(valid[name] as object), [field]: value })).toBe(false);
      }
    }
  });
  it('refuses newlines in console input', () => {
    expect(ok('sendConsoleInput', { ...(valid.sendConsoleInput as object), text: 'a\nstop' })).toBe(false);
  });
  it('keeps secret-annotated fields out of every response schema, and has one in registration', () => {
    const has = (schema: unknown): boolean => JSON.stringify(schema).includes('x-secret');
    for (const name of OPERATION_NAMES) expect(has(OPERATIONS[name].response)).toBe(false);
    expect(has(OPERATIONS.registerDefinition.request)).toBe(true);
    expect(ok('registerDefinition', { ...(valid.registerDefinition as object), secrets: { probe: 's3cret' } })).toBe(true);
    expect(ok('registerDefinition', { ...(valid.registerDefinition as object), secrets: { 'Bad Name': 's' } })).toBe(false);
  });
  it('refuses the filter with an unknown rule kind', () => {
    const registration = { definition: launch, consoleFilter: { refuseInput: [{ match: 'regex', text: '.*' }], redactOutput: [] }, directories };
    expect(ok('registerDefinition', { ...(valid.registerDefinition as object), registration })).toBe(false);
  });
});

describe('versioning', () => {
  it('formats and parses the header', () => {
    expect(parseProtocol(formatProtocol(PROTOCOL_VERSION))).toEqual(PROTOCOL_VERSION);
    const edge = { major: 1, minor: 9999 };
    expect(parseProtocol(formatProtocol(edge))).toEqual(edge);
    expect(Value.Check(ProtocolVersionSchema, edge)).toBe(true);
    expect(Value.Check(ProtocolVersionSchema, { major: 1, minor: 10000 })).toBe(false);
    expect(parseProtocol('0.1')).toBeUndefined();
    expect(parseProtocol('1')).toBeUndefined();
    expect(parseProtocol(undefined)).toBeUndefined();
  });
  it('strips fields a supervisor of an older minor does not declare', () => {
    const minors = { start: { applyUpdate: 1 } };
    const request = { serverId: 'alpha', actor, applyUpdate: true };
    expect(stripNewerFields('start', request, { major: 1, minor: 0 }, minors)).toEqual({ serverId: 'alpha', actor });
    expect(stripNewerFields('start', request, { major: 1, minor: 1 }, minors)).toEqual(request);
    expect(stripNewerFields('start', request, { major: 1, minor: 0 })).toEqual(request);
    expect(FIELD_MINORS).toEqual({});
  });
  it('keeps undeclared keys, even ones named like Object members', () => {
    const request = { serverId: 'alpha', constructor: 1 };
    expect(stripNewerFields('start', request, { major: 1, minor: 0 }, { start: {} })).toEqual(request);
    expect(stripNewerFields('start', request, { major: 1, minor: 0 })).toEqual(request);
  });
  it('offers nothing to a supervisor of another major', () => {
    expect(isOperationAvailable('start', { major: PROTOCOL_VERSION.major + 1, minor: 0 })).toBe(false);
    expect(isOperationAvailable('start', PROTOCOL_VERSION)).toBe(true);
    expect(availableOperations({ major: 2, minor: 9 })).toEqual([]);
  });
  it('lists the operations available at a minor', () => {
    expect(isOperationAvailable('start', PROTOCOL_VERSION)).toBe(true);
    expect(availableOperations(PROTOCOL_VERSION)).toEqual(OPERATION_NAMES);
  });
});

describe('error model', () => {
  it('includes not-implemented and unsupported-version, and rejects an unknown code', () => {
    expect(ERROR_CODES).toContain('not-implemented');
    expect(ERROR_CODES).toContain('unsupported-version');
    expect(Value.Check(ErrorResponseSchema, { error: { code: 'unsupported-version', message: 'x', supported: { major: 1, minor: 0 } } })).toBe(true);
    expect(Value.Check(ErrorResponseSchema, { error: { code: 'unsupported-version', message: 'x', supported: { major: 10000, minor: 0 } } })).toBe(false);
    expect(Value.Check(ErrorResponseSchema, { error: { code: 'boom', message: 'x' } })).toBe(false);
    expect(Value.Check(ErrorResponseSchema, { error: { code: 'internal', message: 'x', stack: 's' } })).toBe(false);
  });
});
