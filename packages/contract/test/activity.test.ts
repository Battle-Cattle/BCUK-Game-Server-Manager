import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Value from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVITY_DETAILS_SCHEMAS, ACTIVITY_EVENT_TYPES, ActivityEventSchema, MAX_DETAILS_ENTRIES, REDACTED, isValidActivityEvent, redactDetails, type ActivityEvent } from '../src/index.ts';
import { appendAuditLine, spoolFileName } from '../src/activity/spool.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-spool-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const event: ActivityEvent = {
  id: '11111111-1111-4111-8111-111111111111',
  occurredAt: '2026-12-19T10:00:00.000Z',
  source: 'supervisor',
  type: 'server.crash',
  serverId: 'alpha',
  actor: { type: 'system', id: 'supervisor' },
  outcome: 'failure',
  details: { exitCode: 1, restartScheduled: true },
};

describe('redactDetails', () => {
  it('replaces secret-named keys at any depth, in any case, and keeps the rest', () => {
    const out = redactDetails({ Password: 'p', nested: { 'x-Auth-Token': 't', keep: 1, list: [{ apiKey: 'k', ok: true }] }, keyId: 'svc-1' });
    expect(out).toEqual({ Password: REDACTED, nested: { 'x-Auth-Token': REDACTED, keep: 1, list: [{ apiKey: REDACTED, ok: true }] }, keyId: 'svc-1' });
  });

  it('replaces credential-looking text under an innocent key, short or long', () => {
    const out = redactDetails({ note: 'sent Authorization: Bearer abcdef123456 to host', other: 'Authorization: Basic dTpw', short: 'Bearer abc', prose: 'a basic one' });
    expect(JSON.stringify(out)).not.toContain('abcdef123456');
    expect(JSON.stringify(out)).not.toContain('dTpw');
    expect(out).toMatchObject({ short: REDACTED, prose: 'a basic one' });
  });

  it('redacts compound code names but keeps exit codes and key ids', () => {
    const out = redactDetails({ recovery_code: 'a-b-c', recoveryCode: 'd', authCode: 'e', code_verifier: 'f', codeVerifier: 'g', exitCode: 137, keyId: 'svc-1' });
    expect(out).toEqual({ recovery_code: REDACTED, recoveryCode: REDACTED, authCode: REDACTED, code_verifier: REDACTED, codeVerifier: REDACTED, exitCode: 137, keyId: 'svc-1' });
  });

  it('cuts long strings and deep nesting and never mutates the input', () => {
    const input = { text: 'x'.repeat(5000), a: { b: { c: { d: { e: { f: { g: 'deep' } } } } } } };
    const out = JSON.stringify(redactDetails(input));
    expect(out.length).toBeLessThan(1500);
    expect(out).not.toContain('deep');
    expect(input.text).toHaveLength(5000);
  });

  it('does not keep values with no JSON form', () => {
    expect(redactDetails({ f: () => 'secret body' })).toEqual({ f: REDACTED });
  });
});

describe('ActivityEventSchema', () => {
  it('accepts a valid event and refuses an unknown type, a bad id or extra fields', () => {
    expect(Value.Check(ActivityEventSchema, event)).toBe(true);
    expect(Value.Check(ActivityEventSchema, { ...event, type: 'server.explode' })).toBe(false);
    expect(Value.Check(ActivityEventSchema, { ...event, id: 'nope' })).toBe(false);
    expect(Value.Check(ActivityEventSchema, { ...event, extra: 1 })).toBe(false);
  });
});

describe('per-event-type details schemas', () => {
  const valid = {
    'server.created': { adapter: 'minecraft-java', launchDefinitionId: 'vanilla' },
    'server.imported': { adapter: 'minecraft-java' },
    'server.deleted': { filesDeleted: false },
    'server.start': { reason: 'user', applyUpdate: true },
    'server.stop': { reason: 'inactivity', graceful: true },
    'server.restart': { applyUpdate: false },
    'server.crash': { exitCode: 137, signal: 'SIGKILL' },
    'server.state_settled': { state: 'stopped', cause: 'reboot' },
    'server.forced_termination': { stage: 'confirmed', reason: 'stop_timeout', graceSeconds: 30, handoff: 'done' },
    'server.config_changed': { fields: ['max_players'] },
    'server.install_failed': { stage: 'download', cause: 'network' },
    'server.register': { definitionHash: 'a'.repeat(64) },
    'server.directory_refused': { cause: 'changed' },
    'server.secret_set': { size: 12, role: 'admin' },
    'server.hold_set': { reason: 'backup', ttlMs: 60_000, role: 'admin' },
    'server.job_requested': { job: 'download', toolId: 'downloader', role: 'admin' },
    'server.secret_removed': { size: 12 },
    'server.remove': { definitionHash: '0123456789abcdef'.repeat(4) },
    'supervisor.request_refused': { refusal: 'unauthorized', status: 401, operation: 'health' },
    'auth.sign_in': { method: 'discord' },
    'auth.sign_in_failed': { reason: 'denied' },
    'auth.sign_out': {},
    'auth.session_ended': { reason: 'expired' },
    'auth.permission_denied': { permission: 'server:start' },
    'auth.grant_changed': { subjectId: '123456789012345678', change: 'granted', permissions: ['server:start'] },
    'auth.mapping_changed': { change: 'added', discordId: '123456789012345678' },
    'auth.service_key_used': { keyId: 'svc-1' },
    'auth.service_key_rotated': { keyId: 'svc-2', previousKeyId: 'svc-1' },
    'auth.recovery_issued': { expiresAt: '2026-12-19T10:00:00.000Z' },
    'auth.recovery_redeemed': {},
  } as const;

  it('has a schema and a valid example for every event type', () => {
    expect(Object.keys(valid).sort()).toEqual([...ACTIVITY_EVENT_TYPES].sort());
    expect(Object.keys(ACTIVITY_DETAILS_SCHEMAS).sort()).toEqual([...ACTIVITY_EVENT_TYPES].sort());
  });

  it.each(Object.entries(valid))('%s accepts its own fields and refuses an extra or mistyped one', (type, details) => {
    const candidate = { ...event, type };
    expect(isValidActivityEvent({ ...candidate, details })).toBe(true);
    expect(isValidActivityEvent({ ...candidate, details: { ...details, note: 'extra' } })).toBe(false);
    for (const key of Object.keys(details)) {
      expect(isValidActivityEvent({ ...candidate, details: { ...details, [key]: { nested: 1 } } })).toBe(false);
    }
  });

  it('refuses a sparse array in details and accepts a dense one', () => {
    const fields = new Array<string>(1);
    expect(isValidActivityEvent({ ...event, type: 'server.config_changed', details: { fields } })).toBe(false);
    const masked = Object.assign(new Array<string>(1), { extra: 'x' });
    expect(isValidActivityEvent({ ...event, type: 'server.config_changed', details: { fields: masked } })).toBe(false);
    expect(isValidActivityEvent({ ...event, type: 'server.config_changed', details: { fields: new Array<string>(1_000_000_000) } })).toBe(false);
    const permissions = new Array<string>(2);
    permissions[1] = 'server:start';
    const grant = { subjectId: '123456789', change: 'granted', permissions };
    expect(isValidActivityEvent({ ...event, type: 'auth.grant_changed', details: grant })).toBe(false);
    expect(isValidActivityEvent({ ...event, type: 'auth.grant_changed', details: { ...grant, permissions: ['server:start'] } })).toBe(true);
    expect(isValidActivityEvent({ ...event, type: 'server.config_changed', details: { fields: ['motd'] } })).toBe(true);
  });

  it('refuses a credential-shaped value in a text field', () => {
    for (const bad of [
      'Bearer abcdefgh12345678',
      'a b',
      'sk-live/abc',
      'x'.repeat(65),
      'sk_live_short',
      'ghp_short',
      'xoxb-short',
      'sk-short',
      'key.sk-short',
      'glpat-short',
      'AKIAABCDEFGH',
      'eyJshort',
      'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
    ]) {
      expect(isValidActivityEvent({ ...event, type: 'auth.service_key_used', details: { keyId: bad } })).toBe(false);
    }
    expect(isValidActivityEvent({ ...event, type: 'auth.service_key_used', details: { keyId: 'task-key' } })).toBe(true);
    expect(isValidActivityEvent({ ...event, type: 'server.created', details: { adapter: 'minecraft-java', launchDefinitionId: 'a token here' } })).toBe(false);
    expect(isValidActivityEvent({ ...event, type: 'auth.sign_in_failed', details: { reason: 'Bearer abcdefgh12345678' } })).toBe(false);
  });

  it('accepts every id the registry accepts for an adapter, long or prefixed, and only those', () => {
    const created = (adapter: string) => ({ ...event, type: 'server.created', details: { adapter, launchDefinitionId: 'minecraftjavaedition2024x' } });
    expect(isValidActivityEvent(created('minecraftjavaedition2024x'))).toBe(true);
    expect(isValidActivityEvent(created('a'.repeat(64)))).toBe(true);
    expect(isValidActivityEvent(created('xoxb-game'))).toBe(true);
    expect(isValidActivityEvent(created('sk spaces'))).toBe(false);
    expect(isValidActivityEvent(created('Upper'))).toBe(false);
  });

  it('accepts a long configuration field name from a schema but still refuses a vendor prefix', () => {
    const changed = (fields: string[]) => ({ ...event, type: 'server.config_changed', details: { fields } });
    expect(isValidActivityEvent(changed(['allowNetherPortalsCreation', 'max_players']))).toBe(true);
    expect(isValidActivityEvent(changed(['ghp_short']))).toBe(false);
    expect(isValidActivityEvent(changed(['has space']))).toBe(false);
  });

  it('keeps an accepted event valid after it is written: an undefined optional field is dropped, not redacted', () => {
    const start: ActivityEvent = { ...event, type: 'server.start', details: { reason: undefined, applyUpdate: true } };
    expect(isValidActivityEvent(start)).toBe(true);
    appendAuditLine(dir, start);
    const stored = JSON.parse(readFileSync(join(dir, spoolFileName(start.occurredAt)), 'utf8')) as ActivityEvent;
    expect(stored.details).toEqual({ applyUpdate: true });
    expect(isValidActivityEvent(stored)).toBe(true);
    expect(redactDetails({ a: undefined, b: 1 })).toEqual({ b: 1 });
  });

  it('treats missing details as empty, refusing a type that requires a field', () => {
    expect(isValidActivityEvent({ ...event, type: 'auth.sign_out', details: undefined })).toBe(true);
    expect(isValidActivityEvent({ ...event, type: 'server.deleted', details: undefined })).toBe(false);
  });
});

describe('details bounds', () => {
  it('bounds a list by the number of entries redaction keeps, so what is validated is what is stored', () => {
    const grant = (count: number) => ({ ...event, type: 'auth.grant_changed', details: { subjectId: '123456789012345678', change: 'granted', permissions: Array.from({ length: count }, (_, i) => `perm_${String(i)}`) } });
    expect(isValidActivityEvent(grant(MAX_DETAILS_ENTRIES))).toBe(true);
    expect(isValidActivityEvent(grant(MAX_DETAILS_ENTRIES + 1))).toBe(false);
  });
});

describe('appendAuditLine', () => {
  it('refuses an event outside its schema before writing anything', () => {
    expect(() => {
      appendAuditLine(dir, { ...event, details: { exitCode: 1, token: 'abc123' } });
    }).toThrow(/activity schema/);
    expect(() => readFileSync(join(dir, spoolFileName(event.occurredAt)))).toThrow(/ENOENT/);
  });

  it('appends lines to the monthly file, owner and group only', () => {
    appendAuditLine(dir, event);
    appendAuditLine(dir, { ...event, id: '22222222-2222-4222-8222-222222222222' });
    const file = join(dir, spoolFileName(event.occurredAt));
    expect(spoolFileName(event.occurredAt)).toBe('2026-12.jsonl');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(statSync(file).mode & 0o007).toBe(0);
  });

  it('completes a short write and fails when the file takes no more', () => {
    const shortWrite = (fd: number, bytes: Uint8Array): number => writeSync(fd, bytes.subarray(0, 7));
    appendAuditLine(dir, event, shortWrite);
    const file = join(dir, spoolFileName(event.occurredAt));
    expect(JSON.parse(readFileSync(file, 'utf8')) as ActivityEvent).toMatchObject({ id: event.id });
    expect(() => {
      appendAuditLine(dir, { ...event, id: '33333333-3333-4333-8333-333333333333' }, () => 0);
    }).toThrow(/whole record/);
  });

  it('puts a newline between an unfinished tail and the next event', () => {
    const file = join(dir, spoolFileName(event.occurredAt));
    appendFileSync(file, '{"id":');
    appendAuditLine(dir, event);
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines[0]).toBe('{"id":');
    expect(JSON.parse(lines[1] ?? '') as ActivityEvent).toMatchObject({ id: event.id });
  });

  it('keeps flushing after a failed first append and needs the parent directory to exist', () => {
    const audit = join(dir, 'audit');
    expect(() => {
      appendAuditLine(audit, event, () => 0);
    }).toThrow(/whole record/);
    appendAuditLine(audit, event);
    const file = join(audit, spoolFileName(event.occurredAt));
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(() => {
      appendAuditLine(join(dir, 'missing', 'audit'), event);
    }).toThrow(/ENOENT/);
  });

  it('refuses a symlinked monthly file and flushes again after the directory is recreated', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, event);
    rmSync(audit, { recursive: true });
    appendAuditLine(audit, event);
    const file = join(audit, spoolFileName(event.occurredAt));
    rmSync(file);
    symlinkSync(join(dir, 'elsewhere.jsonl'), file);
    expect(() => {
      appendAuditLine(audit, event);
    }).toThrow(/ELOOP/);
  });
});
