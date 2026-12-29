import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HOLDER_OPERATIONS, HolderLineSchema, parseHolderRecord, parseStartRequest } from '../src/launch/index.ts';

const uuid = '11111111-1111-4111-8111-111111111111';
const at = '2026-12-24T00:00:00.000Z';
const hash = 'a'.repeat(64);
const directory = { path: '/srv/alpha', device: '1', inode: '2' };
const holder = { pid: 10, startTicks: '100', executable: { device: '1', inode: '3' } };
const game = { pid: 11, startTicks: '101', executable: { device: '1', inode: '4' }, argv: ['/usr/bin/java', '-jar', 'server.jar'] };
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };

const start = { schemaVersion: 1, serverId: 'alpha', startId: uuid, definitionHash: hash, directories: { install: directory, data: directory, working: directory }, applyUpdate: false };
const begun = { schemaVersion: 1, serverId: 'alpha', startId: uuid, definitionHash: hash, bootId: 'boot-1', holder, preStart: 'none' };
const ended = { ...begun, runId: 'run-1', game, readyAt: at, stopAccepted: { at, attemptId: uuid, actor }, exit: { at, code: 0 } };

describe.each([
  ['start request', parseStartRequest, start, ['schemaVersion', 'serverId', 'startId', 'definitionHash', 'directories', 'applyUpdate']],
  ['holder record', parseHolderRecord, begun, ['schemaVersion', 'serverId', 'startId', 'definitionHash', 'bootId', 'holder', 'preStart']],
] as const)('the %s', (_, parse, valid, required) => {
  const read = (value: object, serverId = 'alpha'): string => parse(serverId, JSON.stringify(value)).kind;

  it('reads a valid file', () => {
    expect(parse('alpha', JSON.stringify(valid))).toEqual({ kind: 'ok', record: valid });
  });

  it.each(required)('is refused without %s', (field) => {
    expect(read(Object.fromEntries(Object.entries(valid).filter(([name]) => name !== field)))).toBe('corrupt');
  });

  it('is refused with an unknown field, for another server or as broken text', () => {
    expect(read({ ...valid, extra: true })).toBe('corrupt');
    expect(read(valid, 'beta')).toBe('corrupt');
    expect(parse('alpha', '{').kind).toBe('corrupt');
  });

  it('is left alone when a newer version wrote it', () => {
    expect(read({ ...valid, schemaVersion: 2 })).toBe('newer-version');
  });
});

describe('the holder record of a run', () => {
  const read = (value: object): string => parseHolderRecord('alpha', JSON.stringify(value)).kind;

  it('takes a finished run, stopped by systemd or by a signal', () => {
    expect(read(ended)).toBe('ok');
    expect(read({ ...ended, stopAccepted: { at, attemptId: uuid }, exit: { at, signal: 'SIGKILL' } })).toBe('ok');
  });

  it('refuses an exit that says both or neither of code and signal, and a game without its command', () => {
    expect(read({ ...ended, exit: { at, code: 0, signal: 'SIGTERM' } })).toBe('corrupt');
    expect(read({ ...ended, exit: { at } })).toBe('corrupt');
    expect(read({ ...ended, game: { ...game, argv: [] } })).toBe('corrupt');
  });
});

describe('the holder socket protocol', () => {
  const protocol = { major: 1, minor: 0 };
  const requests = {
    attest: { protocol },
    stop: { protocol, startId: uuid, attemptId: uuid, actor },
    shutdown: { protocol },
    console: { protocol, afterSeq: 0 },
    input: { protocol, startId: uuid, text: 'say hi' },
  };
  const responses = {
    attest: { protocol, startId: uuid, holder, game, readyAt: at },
    stop: { accepted: true },
    shutdown: { accepted: true },
    console: { seq: 0, at, text: 'Done' },
    input: { accepted: true, written: false },
  };
  const names = ['attest', 'stop', 'shutdown', 'console', 'input'] as const;

  it.each(names)('%s takes its own request and response and no unknown field', (name) => {
    const operation = HOLDER_OPERATIONS[name];
    expect(Value.Check(operation.request, requests[name])).toBe(true);
    expect(Value.Check(operation.response, responses[name])).toBe(true);
    expect(Value.Check(operation.request, { ...requests[name], extra: true })).toBe(false);
    expect(Value.Check(operation.response, { ...responses[name], extra: true })).toBe(false);
  });

  it('has exactly those operations', () => {
    expect(Object.keys(HOLDER_OPERATIONS)).toEqual(['attest', 'stop', 'shutdown', 'console', 'input']);
  });

  it.each(names)('refuses a %s request without its protocol version', (name) => {
    const without = Object.fromEntries(Object.entries(requests[name]).filter(([field]) => field !== 'protocol'));
    expect(Value.Check(HOLDER_OPERATIONS[name].request, without)).toBe(false);
  });

  it('refuses a stop that does not name its run', () => {
    expect(Value.Check(HOLDER_OPERATIONS.stop.request, { protocol, attemptId: uuid, actor })).toBe(false);
  });

  it('refuses input with a line break', () => {
    expect(Value.Check(HOLDER_OPERATIONS.input.request, { protocol, startId: uuid, text: 'a\nstop' })).toBe(false);
  });

  it('bounds a line of output', () => {
    expect(Value.Check(HolderLineSchema, { seq: 0, at, text: 'Done' })).toBe(true);
    expect(Value.Check(HolderLineSchema, { seq: 0, at, text: 'x'.repeat(4097) })).toBe(false);
  });
});
