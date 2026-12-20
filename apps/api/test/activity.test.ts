import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendAuditLine } from '@gsm/contract/runtime';
import type { ActivityEvent } from '@gsm/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityError, listEvents, QuarantineFullError, quarantineStatus, recordEvent, reconcileSupervisorAudit, replayQuarantine } from '../src/activity/index.ts';
import { MAX_QUARANTINED_LINES } from '../src/activity/quarantine.ts';
import type { Db } from '../src/db/database.ts';
import { openManagerDatabase } from '../src/db/index.ts';

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-activity-'));
  db = openManagerDatabase(join(dir, 'data'));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Builds a supervisor event.
 * @param n - A number that makes the id unique.
 * @param type - The event type.
 * @returns The event.
 */
function supervisorEvent(n: number, type: ActivityEvent['type'] = 'server.start'): ActivityEvent {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    occurredAt: `2026-12-19T10:00:0${String(n)}.000Z`,
    source: 'supervisor',
    type,
    serverId: 'alpha',
    actor: { type: 'system', id: 'supervisor' },
    outcome: 'success',
  };
}

describe('recordEvent and listEvents', () => {
  it('records the actor, server, outcome and request id, newest first', () => {
    recordEvent(db, { type: 'server.created', serverId: 'alpha', actor: { type: 'user', id: '123', via: 'browser' }, outcome: 'success', requestId: 'req-1', details: { adapter: 'minecraft-java' } });
    recordEvent(db, { type: 'auth.permission_denied', actor: { type: 'service', id: 'key-1', via: 'bot' }, outcome: 'denied', details: { permission: 'server:start' } });
    const [latest, first] = listEvents(db);
    expect(latest?.type).toBe('auth.permission_denied');
    expect(latest?.actor).toEqual({ type: 'service', id: 'key-1', via: 'bot' });
    expect(first).toMatchObject({ type: 'server.created', serverId: 'alpha', requestId: 'req-1', source: 'api', outcome: 'success' });
    expect(first?.actor).toEqual({ type: 'user', id: '123', via: 'browser' });
  });

  it('refuses an event time it cannot order, and an unreadable cursor, instead of dropping them', () => {
    expect(() => recordEvent(db, { type: 'server.stop', actor: { type: 'user' }, outcome: 'success', occurredAt: '2026-12-19T10:00:00Z[UTC]' })).toThrow(/activity schema/);
    expect(listEvents(db)).toEqual([]);
    expect(() => listEvents(db, { before: { occurredAt: '2026-11-30T23:59:59.000Z[UTC]', seq: 1 } })).toThrow(/cursor/);
  });

  it('survives a restart of the database', () => {
    recordEvent(db, { type: 'server.start', serverId: 'alpha', actor: { type: 'user', id: '1' }, outcome: 'success' });
    db.close();
    db = openManagerDatabase(join(dir, 'data'));
    expect(listEvents(db).map((event) => event.type)).toEqual(['server.start']);
  });

  it('filters by server and type and pages backwards', () => {
    for (const serverId of ['alpha', 'beta', 'alpha']) recordEvent(db, { type: 'server.stop', serverId, actor: { type: 'system', id: 'scheduler' }, outcome: 'success' });
    expect(listEvents(db, { serverId: 'alpha' })).toHaveLength(2);
    expect(listEvents(db, { type: 'server.start' })).toHaveLength(0);
    const [newest] = listEvents(db, { limit: 1 });
    expect(listEvents(db, { before: newest })).toHaveLength(2);
  });

  it('refuses details outside the type\'s closed schema and stores nothing', () => {
    const bad = { type: 'auth.sign_in_failed', actor: { type: 'user' }, outcome: 'failure' } as const;
    for (const details of [
      { code: 'oauth-code', password: 'hunter2', reason: 'Bearer abcdefgh12345678' },
      { reason: 'Bearer abcdefgh12345678' },
      { reason: 'denied', note: 'extra' },
      { reason: 42 },
    ]) {
      expect(() => recordEvent(db, { ...bad, details })).toThrow(ActivityError);
    }
    expect(() => recordEvent(db, bad)).toThrow(ActivityError); // a required field is missing
    expect(listEvents(db)).toHaveLength(0);
    recordEvent(db, { ...bad, details: { reason: 'denied' } });
    expect(listEvents(db)[0]?.details).toEqual({ reason: 'denied' });
  });

  it('refuses an invalid event without echoing it', () => {
    expect(() => recordEvent(db, { type: 'server.start', serverId: 'Bad Id!', actor: { type: 'user' }, outcome: 'success' })).toThrow(ActivityError);
  });

  it('records a repeated id once', () => {
    const input = { id: '00000000-0000-4000-8000-0000000000aa', type: 'server.stop', actor: { type: 'user' }, outcome: 'success' } as const;
    recordEvent(db, input);
    recordEvent(db, input);
    expect(listEvents(db)).toHaveLength(1);
  });

  it('is append-only: rows cannot be updated or deleted', () => {
    recordEvent(db, { type: 'server.stop', actor: { type: 'user' }, outcome: 'success' });
    expect(() => {
      db.exec("UPDATE activity_events SET outcome = 'failure'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec('DELETE FROM activity_events');
    }).toThrow(/append-only/);
  });

  it('keeps the original row when a replacement insert reuses an event id', () => {
    const id = recordEvent(db, { type: 'server.stop', actor: { type: 'user' }, outcome: 'success' });
    const before = listEvents(db);
    expect(() => {
      db.exec(
        `INSERT OR REPLACE INTO activity_events (id, occurred_at, occurred_ms, recorded_at, source, type, actor_type, outcome)
         VALUES ('${id}', '2026-12-19T10:00:00.000Z', 1766138400000, '2026-12-19T10:00:00.000Z', 'api', 'server.start', 'user', 'failure')`,
      );
    }).toThrow(/append-only/);
    expect(listEvents(db)).toEqual(before);
  });
});

describe('reconcileSupervisorAudit', () => {
  it('shows events written while the API was offline once it reconnects, and not twice', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    appendAuditLine(audit, supervisorEvent(2, 'server.crash'));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 2, duplicates: 0, rejected: 0 });
    expect(listEvents(db).map((event) => event.source)).toEqual(['supervisor', 'supervisor']);
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 0, duplicates: 0, rejected: 0 });
    appendAuditLine(audit, supervisorEvent(3));
    expect(reconcileSupervisorAudit(db, audit).ingested).toBe(1);
    expect(listEvents(db)).toHaveLength(3);
  });

  it('skips invalid lines, leaves a half-written last line for later and cannot claim to be the API', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    const file = join(audit, '2026-12.jsonl');
    appendFileSync(file, 'not json\n');
    appendFileSync(file, `${JSON.stringify({ ...supervisorEvent(2), source: 'api' })}\n`);
    const partial = JSON.stringify(supervisorEvent(3));
    appendFileSync(file, partial.slice(0, 20));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 2, duplicates: 0, rejected: 1 });
    expect(listEvents(db).every((event) => event.source === 'supervisor')).toBe(true);
    appendFileSync(file, `${partial.slice(20)}\n`);
    expect(reconcileSupervisorAudit(db, audit).ingested).toBe(1);
  });

  it('re-reads a replaced file without duplicating, and ignores a missing directory and a symlink', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    appendAuditLine(audit, supervisorEvent(2));
    reconcileSupervisorAudit(db, audit);
    writeFileSync(join(audit, '2026-12.jsonl'), `${JSON.stringify(supervisorEvent(1))}\n`);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 0, duplicates: 1 });
    writeFileSync(join(dir, 'outside.jsonl'), `${JSON.stringify(supervisorEvent(9))}\n`);
    symlinkSync(join(dir, 'outside.jsonl'), join(audit, '2027-01.jsonl'));
    expect(reconcileSupervisorAudit(db, audit).ingested).toBe(0);
    expect(reconcileSupervisorAudit(db, join(dir, 'none'))).toEqual({ ingested: 0, duplicates: 0, rejected: 0 });
  });

  it('skips a socket named like an audit file and still reads the later files', async () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(audit, '2026-11.jsonl'), resolve);
    });
    try {
      expect(reconcileSupervisorAudit(db, audit).ingested).toBe(1);
    } finally {
      server.close();
    }
  });

  it('re-reads a file replaced by one of the same size and counts blank lines as rejected', () => {
    const audit = join(dir, 'audit');
    const file = join(audit, '2026-12.jsonl');
    appendAuditLine(audit, supervisorEvent(1));
    reconcileSupervisorAudit(db, audit);
    const replacement = `${JSON.stringify(supervisorEvent(2))}\n`;
    expect(replacement.length).toBe(readFileSync(file, 'utf8').length);
    writeFileSync(file, replacement);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 1 });
    appendFileSync(file, '\n   \n');
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 0, duplicates: 0, rejected: 2 });
    expect(listEvents(db)).toHaveLength(2);
  });

  it('re-reads a file rewritten in place after its first bytes, keeping the same size', () => {
    const audit = join(dir, 'audit');
    const file = join(audit, '2026-12.jsonl');
    appendAuditLine(audit, { ...supervisorEvent(1), details: { fields: Array.from({ length: 12 }, (_, i) => `field_${String(i)}_${'ab_'.repeat(13)}`) }, type: 'server.config_changed' });
    appendAuditLine(audit, supervisorEvent(2));
    reconcileSupervisorAudit(db, audit);
    const original = readFileSync(file);
    const changed = Buffer.from(original.toString('utf8').replace('000000000002', '000000000003'));
    expect(changed).toHaveLength(original.length);
    expect(changed.subarray(0, 256).equals(original.subarray(0, 256))).toBe(true); // only a later byte differs
    writeFileSync(file, changed);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 1, duplicates: 1 });
  });

  it('keeps the event appended after a crash-truncated line', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    appendFileSync(join(audit, '2026-12.jsonl'), '{"id":');
    appendAuditLine(audit, supervisorEvent(2));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 2, duplicates: 0, rejected: 1 });
  });

  it('skips a directory named like an audit file and reports an unreadable audit directory', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    mkdirSync(join(audit, '2027-02.jsonl'));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 0 });
    writeFileSync(join(dir, 'not-a-directory'), '');
    expect(() => reconcileSupervisorAudit(db, join(dir, 'not-a-directory'))).toThrow(/ENOTDIR/);
  });

  it('reconciles a file much larger than the read chunk, resumes after it and detects a rewrite deep inside it', () => {
    const audit = join(dir, 'audit');
    const file = join(audit, '2026-12.jsonl');
    appendAuditLine(audit, supervisorEvent(1));
    const filler = `${'x'.repeat(200_000)}\n`; // rejected lines that push the file past several chunks
    appendFileSync(file, filler.repeat(3));
    appendAuditLine(audit, supervisorEvent(2));
    expect(readFileSync(file).length).toBeGreaterThan(3 * 64 * 1024);
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 2, duplicates: 0, rejected: 3 });
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 0, duplicates: 0, rejected: 0 });
    appendAuditLine(audit, supervisorEvent(3));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 0 });
    const original = readFileSync(file);
    const changed = Buffer.from(original);
    changed[300_000] = 0x79; // a byte deep in the saved prefix
    writeFileSync(file, changed);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 0, duplicates: 3 });
  });

  it('rejects a line over the limit without holding it, whether or not it ends in a newline yet', () => {
    const audit = join(dir, 'audit');
    const file = join(audit, '2026-12.jsonl');
    appendAuditLine(audit, supervisorEvent(1));
    appendFileSync(file, 'y'.repeat(1_100_000));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 0 });
    appendFileSync(file, '\n');
    appendAuditLine(audit, supervisorEvent(2));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 1 });
  });

  it('keeps a line whose event time cannot be ordered for replay instead of counting it stored', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit, { recursive: true });
    writeFileSync(join(audit, '2026-12.jsonl'), `${JSON.stringify({ ...supervisorEvent(1), occurredAt: '2026-12-19T10:00:00Z[UTC]' })}\n`);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 0, duplicates: 0, rejected: 1 });
    expect(db.prepare('SELECT count(*) AS c FROM activity_quarantine').get()).toMatchObject({ c: 1 });
  });

  it('reports a file it cannot ingest and still reads the later files', () => {
    const audit = join(dir, 'audit');
    appendAuditLine(audit, supervisorEvent(1));
    writeFileSync(join(audit, '2026-11.jsonl'), `${JSON.stringify(supervisorEvent(2))}\n`);
    db.exec(`CREATE TRIGGER fail_one BEFORE INSERT ON activity_events WHEN NEW.id = '${supervisorEvent(2).id}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 0, failedFiles: ['2026-11.jsonl'] });
    db.exec('DROP TRIGGER fail_one');
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 0 });
  });

  it('lists an earlier file ingested late before the later file, and pages stay stable across both passes', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit, { recursive: true });
    const early = { ...supervisorEvent(1), occurredAt: '2026-11-30T23:59:59.000Z' };
    writeFileSync(join(audit, '2026-11.jsonl'), `${JSON.stringify(early)}\n`);
    appendAuditLine(audit, supervisorEvent(2));
    appendAuditLine(audit, supervisorEvent(3));
    db.exec(`CREATE TRIGGER fail_one BEFORE INSERT ON activity_events WHEN NEW.id = '${early.id}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 2, failedFiles: ['2026-11.jsonl'] });
    const [newest] = listEvents(db, { limit: 1 });
    db.exec('DROP TRIGGER fail_one');
    expect(reconcileSupervisorAudit(db, audit).ingested).toBe(1);
    expect(listEvents(db).map((event) => event.id)).toEqual([supervisorEvent(3).id, supervisorEvent(2).id, early.id]);
    expect(listEvents(db, { before: newest }).map((event) => event.id)).toEqual([supervisorEvent(2).id, early.id]); // the cursor from the first pass still pages correctly
  });

  it('rejects supervisor lines whose details are outside the schema, so a careless writer stores nothing', () => {
    const audit = join(dir, 'audit');
    appendFileSyncRaw(audit, { ...supervisorEvent(1), details: { token: 'leaky-token' } });
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 1, rejected: 1 });
    expect(JSON.stringify(listEvents(db))).not.toContain('leaky-token');
  });
});

describe('the audit quarantine', () => {
  it('keeps a refused line before the checkpoint passes it and stores it once when replayed by a reader that accepts it', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const refused = JSON.stringify({ ...supervisorEvent(1), details: { surprise: 'x' } });
    writeFileSync(join(audit, '2026-12.jsonl'), `${refused}\n\n`);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 0, rejected: 2 });
    expect(quarantineStatus(db)).toEqual({ lines: 1, bytes: Buffer.byteLength(refused) });
    expect(reconcileSupervisorAudit(db, audit).rejected).toBe(0); // the checkpoint moved on
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 0, remaining: 1 }); // this reader still refuses it
    db.prepare('UPDATE activity_quarantine SET line = ?').run(Buffer.from(JSON.stringify(supervisorEvent(1))));
    expect(replayQuarantine(db)).toEqual({ replayed: 1, duplicates: 0, remaining: 0 });
    expect(listEvents(db)).toHaveLength(1);
    expect(quarantineStatus(db).lines).toBe(0);
  });

  it('keeps one copy of a line read again and holds the checkpoint when it is full', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const file = join(audit, '2026-12.jsonl');
    writeFileSync(file, 'not json\n');
    reconcileSupervisorAudit(db, audit);
    rmSync(file);
    writeFileSync(file, 'not json\n');
    db.exec('DELETE FROM activity_ingest'); // force a re-read whatever the file system does with inodes
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ rejected: 1 });
    expect(quarantineStatus(db).lines).toBe(1);
    const insert = db.prepare('INSERT INTO activity_quarantine (line_hash, file, line, quarantined_at) VALUES (?, ?, ?, ?)');
    for (let n = 0; n < MAX_QUARANTINED_LINES - 1; n += 1) insert.run(`h${String(n)}`, 'f', Buffer.from('x'), 't');
    appendFileSync(file, 'another bad line\n');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ failedFiles: ['2026-12.jsonl'] });
    expect(new QuarantineFullError().code).toBe('quarantine_full');
    db.exec('DELETE FROM activity_quarantine');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ rejected: 1 }); // the held line was not consumed: it is read again and kept
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('keeps the original bytes of a line that is not valid UTF-8, one row for each distinct line', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const first = Buffer.from([0x7b, 0x80, 0x7d]);
    const second = Buffer.from([0x7b, 0x81, 0x7d]);
    writeFileSync(join(audit, '2026-12.jsonl'), Buffer.concat([first, Buffer.from('\n'), second, Buffer.from('\n')]));
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ rejected: 2 });
    const kept = (db.prepare('SELECT line FROM activity_quarantine').all() as { line: Uint8Array }[]).map((row) => Buffer.from(row.line).toString('hex')).sort();
    expect(kept).toEqual([first.toString('hex'), second.toString('hex')]);
    writeFileSync(join(audit, '2026-11.jsonl'), Buffer.from([0xa0, 0x0a, 0x20, 0x09, 0x0a])); // a lone 0xA0 is not blank; spaces and tabs are
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ rejected: 2 });
    expect(quarantineStatus(db).lines).toBe(3);
  });

  it('removes a kept line whose event is already stored and refuses to keep more than the byte bound', () => {
    recordEvent(db, { ...supervisorEvent(1), source: undefined } as never);
    db.prepare('INSERT INTO activity_quarantine (line_hash, file, line, quarantined_at) VALUES (?, ?, ?, ?)').run('h', 'f', Buffer.from(JSON.stringify(supervisorEvent(1))), 't');
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 1, remaining: 0 });
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    db.prepare('INSERT INTO activity_quarantine (line_hash, file, line, quarantined_at) VALUES (?, ?, ?, ?)').run('big', 'f', Buffer.alloc(8 * 1024 * 1024, 'x'), 't');
    writeFileSync(join(audit, '2026-12.jsonl'), 'bad line\n');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ failedFiles: ['2026-12.jsonl'] });
  });
});

/**
 * Writes an event line with no redaction, as a faulty writer might.
 * @param audit - The audit directory.
 * @param event - The event.
 */
function appendFileSyncRaw(audit: string, event: ActivityEvent): void {
  appendAuditLine(audit, { ...event, details: undefined });
  appendFileSync(join(audit, '2026-12.jsonl'), `${JSON.stringify({ ...event, id: '00000000-0000-4000-8000-0000000000bb' })}\n`);
}
