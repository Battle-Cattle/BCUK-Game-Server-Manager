import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Value from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityEventSchema, REDACTED, redactDetails, type ActivityEvent } from '../src/index.ts';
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
  details: { exitCode: 1, token: 'abc123' },
};

describe('redactDetails', () => {
  it('replaces secret-named keys at any depth, in any case, and keeps the rest', () => {
    const out = redactDetails({ Password: 'p', nested: { 'x-Auth-Token': 't', keep: 1, list: [{ apiKey: 'k', ok: true }] }, keyId: 'svc-1' });
    expect(out).toEqual({ Password: REDACTED, nested: { 'x-Auth-Token': REDACTED, keep: 1, list: [{ apiKey: REDACTED, ok: true }] }, keyId: 'svc-1' });
  });

  it('replaces credential-looking text under an innocent key', () => {
    const out = redactDetails({ note: 'sent Authorization: Bearer abcdef123456 to host' });
    expect(JSON.stringify(out)).not.toContain('abcdef123456');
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

describe('appendAuditLine', () => {
  it('appends redacted lines to the monthly file, owner and group only', () => {
    appendAuditLine(dir, event);
    appendAuditLine(dir, { ...event, id: '22222222-2222-4222-8222-222222222222' });
    const file = join(dir, spoolFileName(event.occurredAt));
    expect(spoolFileName(event.occurredAt)).toBe('2026-12.jsonl');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.join('')).not.toContain('abc123');
    expect(statSync(file).mode & 0o007).toBe(0);
  });
});
