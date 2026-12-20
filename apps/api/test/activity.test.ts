import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { appendAuditLine } from '@gsm/contract/runtime';
import type { ActivityEvent } from '@gsm/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ActivityError,
  exportAndReleaseLine,
  listEvents,
  listQuarantine,
  QuarantineFullError,
  quarantineStatus,
  recordEvent,
  reconcileSupervisorAudit,
  replayQuarantine,
  stalledFiles,
} from '../src/activity/index.ts';
import { MAX_QUARANTINED_LINES } from '../src/activity/quarantine.ts';
import { storeEvent } from '../src/activity/log.ts';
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
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 0, conflicts: 0, remaining: 1 }); // this reader still refuses it
    db.prepare('UPDATE activity_quarantine SET line = ?').run(Buffer.from(JSON.stringify(supervisorEvent(1))));
    expect(replayQuarantine(db)).toEqual({ replayed: 1, duplicates: 0, conflicts: 0, remaining: 0 });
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
    const insert = db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)');
    for (let n = 0; n < MAX_QUARANTINED_LINES - 1; n += 1) insert.run(`h${String(n)}`, Buffer.from('x'), 't');
    appendFileSync(file, 'another bad line\n');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ stalled: [{ file: '2026-12.jsonl', reason: 'quarantine_full' }] });
    expect(new QuarantineFullError().code).toBe('quarantine_full');
    db.exec('DELETE FROM activity_quarantine');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ rejected: 1 }); // the held line was not consumed: it is read again and kept
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('ingests the valid events of a file with more refused lines than the bound, stops at the last line that fit, and continues on the next pass', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const lines = [JSON.stringify(supervisorEvent(1))];
    for (let n = 0; n < MAX_QUARANTINED_LINES + 5; n += 1) lines.push(`bad ${String(n)}`);
    lines.push(JSON.stringify(supervisorEvent(2)));
    writeFileSync(join(audit, '2026-12.jsonl'), `${lines.join('\n')}\n`);
    const first = reconcileSupervisorAudit(db, audit);
    expect(first).toMatchObject({ ingested: 1, rejected: MAX_QUARANTINED_LINES, stalled: [{ file: '2026-12.jsonl', reason: 'quarantine_full' }] });
    expect(quarantineStatus(db).lines).toBe(MAX_QUARANTINED_LINES);
    expect(stalledFiles(db)).toEqual([{ file: '2026-12.jsonl', reason: 'quarantine_full' }]);
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 0, rejected: 0, stalled: [{ file: '2026-12.jsonl', reason: 'quarantine_full' }] }); // no progress while full
    for (const held of listQuarantine(db).slice(0, 10)) exportAndReleaseLine(db, held.hash, join(dir, 'evidence'));
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 1, duplicates: 0, rejected: 5 }); // continues from the stalled line: the last 5 fit, then the valid event after them
    expect(reconcileSupervisorAudit(db, audit)).toEqual({ ingested: 0, duplicates: 0, rejected: 0 });
    expect(stalledFiles(db)).toEqual([]);
  });

  it('lists every file a refused line was seen in, and shows no line text in status or listings', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const secret = JSON.stringify({ ...supervisorEvent(1), details: { token: 'ghp_secretsecretsecret' } });
    writeFileSync(join(audit, '2026-11.jsonl'), `${secret}\n`);
    writeFileSync(join(audit, '2026-12.jsonl'), `${secret}\n`);
    reconcileSupervisorAudit(db, audit);
    const listed = listQuarantine(db);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.files).toEqual(['2026-11.jsonl', '2026-12.jsonl']);
    expect(JSON.stringify([listed, quarantineStatus(db), stalledFiles(db)])).not.toContain('ghp_');
  });

  it('exports a held line to an owner-only evidence file before releasing its row, and frees the capacity', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const [held] = listQuarantine(db);
    const evidence = join(dir, 'evidence');
    expect(exportAndReleaseLine(db, 'no-such-hash', evidence)).toBeUndefined();
    const released = exportAndReleaseLine(db, held?.hash ?? '', evidence);
    expect(released).toMatchObject({ hash: held?.hash, bytes: 7 });
    expect(readFileSync(released?.evidenceFile ?? '', 'utf8')).toBe('refused');
    expect(statSync(released?.evidenceFile ?? '').mode & 0o777).toBe(0o600);
    expect(quarantineStatus(db)).toEqual({ lines: 0, bytes: 0 });
    expect(db.prepare('SELECT count(*) AS c FROM activity_quarantine_source').get()).toMatchObject({ c: 0 });
  });

  it('keeps the row when the evidence file cannot be trusted', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const [held] = listQuarantine(db);
    const evidence = join(dir, 'evidence');
    mkdirSync(evidence);
    writeFileSync(join(evidence, `${held?.hash ?? ''}.line`), 'something else', { mode: 0o600 });
    expect(() => exportAndReleaseLine(db, held?.hash ?? '', evidence)).toThrow(/does not match/);
    expect(quarantineStatus(db).lines).toBe(1);
    rmSync(join(evidence, `${held?.hash ?? ''}.line`));
    writeFileSync(join(evidence, `${held?.hash ?? ''}.line`), 'refused', { mode: 0o600 }); // a retry after a crash finds the same bytes
    expect(exportAndReleaseLine(db, held?.hash ?? '', evidence)).toBeDefined();
  });

  it('refuses an existing evidence file that is a symlink or readable by others, and flushes a nested new directory', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'a', 'b', 'evidence'); // not yet created
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, `${hash}.line`), 'refused');
    chmodSync(join(evidence, `${hash}.line`), 0o644); // explicitly, whatever the umask
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/owner-only/);
    rmSync(join(evidence, `${hash}.line`));
    writeFileSync(join(dir, 'target'), 'refused', { mode: 0o600 });
    symlinkSync(join(dir, 'target'), join(evidence, `${hash}.line`));
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow();
    expect(quarantineStatus(db).lines).toBe(1);
    rmSync(join(evidence, `${hash}.line`));
    expect(exportAndReleaseLine(db, hash, evidence)).toBeDefined(); // an existing nested directory, with the row still held
    expect(exportAndReleaseLine(db, hash, evidence)).toBeUndefined(); // already released
  });

  it('creates and flushes every new level of the evidence directory before releasing', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const fresh = join(dir, 'x', 'y', 'fresh');
    const relativeFresh = relative(process.cwd(), fresh); // a relative path is resolved first, so every ancestor is still walked
    expect(exportAndReleaseLine(db, hash, relativeFresh)).toMatchObject({ evidenceFile: join(fresh, `${hash}.line`) });
    expect(readFileSync(join(fresh, `${hash}.line`), 'utf8')).toBe('refused');
    expect(quarantineStatus(db).lines).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)('keeps the row when a directory above the evidence directory cannot be flushed, and releases it on a retry once it can', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const closed = join(dir, 'write-search-only');
    mkdirSync(closed, { mode: 0o300 }); // new entries can be made in it, but it cannot be opened to flush
    const evidence = join(closed, 'new-parent', 'evidence');
    try {
      expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow();
      expect(quarantineStatus(db).lines).toBe(1);
      expect(statSync(evidence).isDirectory()).toBe(true); // the failed attempt did create the path
    } finally {
      chmodSync(closed, 0o700);
    }
    expect(exportAndReleaseLine(db, hash, evidence)).toBeDefined(); // the retry flushes every ancestor again, now that it can, and only then releases the row
    expect(quarantineStatus(db).lines).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)('retries a relative evidence directory from inside an existing parent while an ancestor above it is still unflushable', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const closed = join(dir, 'write-search-only-relative');
    mkdirSync(closed, { mode: 0o300 });
    const parent = join(closed, 'new-parent');
    const original = process.cwd();
    try {
      expect(() => exportAndReleaseLine(db, hash, join(parent, 'evidence'))).toThrow(); // creates new-parent, cannot flush `closed`
      process.chdir(parent);
      expect(() => exportAndReleaseLine(db, hash, 'evidence')).toThrow(); // relative retry still walks the unreadable ancestor
      expect(quarantineStatus(db).lines).toBe(1);
      chmodSync(closed, 0o700);
      expect(exportAndReleaseLine(db, hash, 'evidence')).toBeDefined();
      expect(quarantineStatus(db).lines).toBe(0);
    } finally {
      process.chdir(original);
      chmodSync(closed, 0o700);
    }
  });

  it('flushes the real ancestor chain when the evidence directory is reached through a symlink', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const actual = join(dir, 'actual-parent');
    mkdirSync(actual);
    symlinkSync(actual, join(dir, 'link'));
    const released = exportAndReleaseLine(db, hash, join(dir, 'link', 'evidence'));
    expect(released?.evidenceFile).toBe(join(realpathSync(actual), 'evidence', `${hash}.line`)); // the receipt names the canonical path
    expect(readFileSync(join(actual, 'evidence', `${hash}.line`), 'utf8')).toBe('refused');
  });

  it('refuses an evidence directory that other users can write to, and keeps the row', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const shared = join(dir, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o770);
    expect(() => exportAndReleaseLine(db, hash, shared)).toThrow(/not writable by others/);
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('rejects an evidence file larger than the held line without reading it, and keeps the row', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'evidence');
    mkdirSync(evidence, { mode: 0o700 });
    writeFileSync(join(evidence, `${hash}.line`), 'refused and a great deal more');
    chmodSync(join(evidence, `${hash}.line`), 0o600);
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/does not match/);
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('rejects an evidence file of the same size with different bytes, and keeps the row', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'evidence');
    mkdirSync(evidence, { mode: 0o700 });
    writeFileSync(join(evidence, `${hash}.line`), 'refusal'); // 7 bytes like 'refused'
    chmodSync(join(evidence, `${hash}.line`), 0o600);
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/does not match/);
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('rejects a named pipe at the evidence path without blocking, and keeps the row', () => {
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    writeFileSync(join(audit, '2026-12.jsonl'), 'refused\n');
    reconcileSupervisorAudit(db, audit);
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'evidence');
    mkdirSync(evidence, { mode: 0o700 });
    execFileSync('mkfifo', [join(evidence, `${hash}.line`)]);
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/regular file/);
    expect(quarantineStatus(db).lines).toBe(1);
  });

  it('counts a held duplicate whose details differ only in key order as a duplicate, not a conflict', () => {
    const stored: ActivityEvent = { ...supervisorEvent(1), details: { reason: 'user', applyUpdate: true } };
    storeEvent(db, stored);
    const reordered = JSON.stringify({ ...stored, details: { applyUpdate: true, reason: 'user' } });
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run('k', Buffer.from(reordered), 't');
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 1, conflicts: 0, remaining: 0 });
    expect(quarantineStatus(db).lines).toBe(0);
  });

  it('does not store a line that an export released before replay ran', () => {
    const valid = JSON.stringify(supervisorEvent(1));
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run('r', Buffer.from(valid), 't');
    expect(exportAndReleaseLine(db, 'r', join(dir, 'evidence'))).toBeDefined();
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 0, conflicts: 0, remaining: 0 });
    expect(listEvents(db)).toEqual([]);
  });

  it('clears a stored stall when the stalled file is replaced by a non-regular file or deleted', () => {
    const insert = db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)');
    const stall = (audit: string, name: string): void => {
      db.exec('DELETE FROM activity_quarantine');
      writeFileSync(join(audit, name), 'refused one\n');
      for (let n = 0; n < MAX_QUARANTINED_LINES; n += 1) insert.run(`${name}${String(n)}`, Buffer.from('x'), 't');
      reconcileSupervisorAudit(db, audit);
    };
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    stall(audit, '2026-11.jsonl');
    expect(stalledFiles(db)).toEqual([{ file: '2026-11.jsonl', reason: 'quarantine_full' }]);
    rmSync(join(audit, '2026-11.jsonl'));
    symlinkSync(join(dir, 'elsewhere'), join(audit, '2026-11.jsonl')); // replaced by a symlink
    reconcileSupervisorAudit(db, audit);
    expect(stalledFiles(db)).toEqual([]);
    stall(audit, '2026-12.jsonl');
    expect(stalledFiles(db)).toEqual([{ file: '2026-12.jsonl', reason: 'quarantine_full' }]);
    rmSync(join(audit, '2026-12.jsonl')); // deleted
    reconcileSupervisorAudit(db, audit);
    expect(stalledFiles(db)).toEqual([]);
  });

  it('keeps the checkpoint hash tied to the bytes stored when the stall line starts in the same chunk or an earlier one', () => {
    const insert = db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)');
    for (let n = 0; n < MAX_QUARANTINED_LINES; n += 1) insert.run(`h${String(n)}`, Buffer.from('x'), 't');
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const valid = (n: number): string => JSON.stringify({ ...supervisorEvent(1), id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` });
    for (const [name, padding, base] of [['2026-11.jsonl', 10, 0], ['2026-12.jsonl', 400, 1000]] as const) {
      const events = Array.from({ length: padding }, (_, n) => valid(base + n + 1)); // 10 events: the bad line starts in the first chunk; 400 (about 80 KiB): in the second
      writeFileSync(join(audit, name), `${events.join('\n')}\n${'x'.repeat(100 * 1024)}\n${valid(base + 900)}\n`); // the bad line also spans a chunk boundary
      expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: padding, stalled: [{ file: name }] });
      db.exec('DELETE FROM activity_quarantine');
      expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ ingested: 1, rejected: 1 }); // resumes at the bad line, so the saved prefix hash matched
      db.exec('DELETE FROM activity_quarantine'); // the bad line is held again by now: start the next file with a full quarantine
      for (let n = 0; n < MAX_QUARANTINED_LINES; n += 1) insert.run(`${name}${String(n)}`, Buffer.from('x'), 't');
    }
  });

  it('keeps a held line whose id is stored with different content, and counts it as a conflict', () => {
    const stored = supervisorEvent(1);
    storeEvent(db, stored);
    const different = JSON.stringify({ ...stored, type: 'server.stop' });
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run('c', Buffer.from(different), 't');
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 0, conflicts: 1, remaining: 0 });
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
    storeEvent(db, supervisorEvent(1));
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run('h', Buffer.from(JSON.stringify(supervisorEvent(1))), 't');
    expect(replayQuarantine(db)).toEqual({ replayed: 0, duplicates: 1, conflicts: 0, remaining: 0 });
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run('big', Buffer.alloc(8 * 1024 * 1024, 'x'), 't');
    writeFileSync(join(audit, '2026-12.jsonl'), 'bad line\n');
    expect(reconcileSupervisorAudit(db, audit)).toMatchObject({ stalled: [{ file: '2026-12.jsonl', reason: 'quarantine_full' }] });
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
