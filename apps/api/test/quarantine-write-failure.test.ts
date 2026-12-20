import type * as fsTypes from 'node:fs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/database.ts';
import { openManagerDatabase } from '../src/db/index.ts';

const failure = vi.hoisted(() => ({ next: false, remove: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fsTypes>();
  const writeFileSync: typeof real.writeFileSync = (target, data, options) => {
    if (failure.next && typeof target === 'number') {
      failure.next = false;
      real.writeSync(target, 'refu'); // part of the line, then the failure
      throw new Error('disk full');
    }
    real.writeFileSync(target, data, options);
  };
  const rmSync: typeof real.rmSync = (target, options) => {
    if (failure.remove) throw new Error('cannot remove');
    real.rmSync(target, options);
  };
  return { ...real, writeFileSync, rmSync };
});

import { exportAndReleaseLine, listQuarantine, quarantineStatus } from '../src/activity/index.ts';
import { quarantineLine } from '../src/activity/quarantine.ts';

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-quarantine-write-'));
  db = openManagerDatabase(join(dir, 'data'));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('evidence export write failure', () => {
  it('reports both errors when the partial file cannot be removed either, keeps the row, and recovers once it is isolated', () => {
    db.transaction(() => {
      quarantineLine(db, '2026-12.jsonl', Buffer.from('refused'));
    });
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'evidence');
    failure.next = true;
    failure.remove = true;
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/disk full; the partial evidence file could not be removed \(cannot remove\)/);
    failure.remove = false;
    expect(existsSync(join(evidence, `${hash}.line`))).toBe(true);
    expect(quarantineStatus(db).lines).toBe(1);
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow(/does not match/); // the partial file is refused, not overwritten
    rmSync(join(evidence, `${hash}.line`)); // isolated by hand
    expect(exportAndReleaseLine(db, hash, evidence)).toBeDefined();
  });

  it('removes the partial file it created, keeps the row, and releases it on a retry', () => {
    db.transaction(() => {
      quarantineLine(db, '2026-12.jsonl', Buffer.from('refused'));
    });
    const hash = listQuarantine(db)[0]?.hash ?? '';
    const evidence = join(dir, 'evidence');
    failure.next = true;
    expect(() => exportAndReleaseLine(db, hash, evidence)).toThrow('disk full');
    expect(existsSync(join(evidence, `${hash}.line`))).toBe(false);
    expect(quarantineStatus(db).lines).toBe(1);
    expect(exportAndReleaseLine(db, hash, evidence)).toBeDefined();
    expect(quarantineStatus(db).lines).toBe(0);
  });
});
