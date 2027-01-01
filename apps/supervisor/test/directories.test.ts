import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import type { Policy, StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identifyDirectories } from '../src/directories/identity.ts';
import { DirectoryError, verifyDirectoryIdentity, type VerifyDeps } from '../src/directories/verify.ts';
import { createAuditSink } from '../src/ipc/audit.ts';
import { createDefinitionStore } from '../src/store/definitions.ts';
import type { Logger } from '@gsm/contract/runtime';

const policy: Policy = {
  runtimes: { java: '/usr/bin/java' },
  environment: [],
  caps: { memoryMb: 100, tasks: 10, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
/** The mock as the logger the code takes; asserted once, where no parameter type is there to accept the mock itself. */
const logger = log as unknown as Logger;

let dir: string;
let deps: VerifyDeps;
const root = (name = ''): string => join(dir, 'games', name);

/**
 * Registers a server whose install and data root is a new directory of the same name.
 * @param serverId - The server.
 * @returns Its state record.
 */
async function registered(serverId: string): Promise<StateRecord> {
  mkdirSync(root(serverId), { recursive: true });
  const registration: Registration = {
    definition: {
      executable: 'java',
      arguments: [],
      workingDirectory: '.',
      environment: {},
      limits: {},
      ports: [],
      readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
      stop: { kind: 'none' },
      expectedRestartExitCodes: [],
      preStart: { kind: 'none' },
      probe: { kind: 'none' },
    },
    consoleFilter: { refuseInput: [], redactOutput: [] },
    directories: { install: root(serverId), data: root(serverId) },
  };
  const directories = identifyDirectories(registration, root());
  if (directories === undefined) throw new Error('the fixture directories were refused');
  await deps.store.save(serverId, { registrationId: '11111111-1111-4111-8111-111111111111', registration, directories });
  const record = await deps.store.read(serverId);
  if (record === undefined) throw new Error('the fixture was not stored');
  return record;
}

/**
 * @returns The audit lines written.
 */
function audited(): unknown[] {
  const audit = join(dir, 'audit');
  return readdirSync(audit).flatMap((file) => readFileSync(join(audit, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown));
}

/**
 * Expects a record to be refused and the refusal to be audited, without a path in the line.
 * @param record - The record.
 * @param reason - Why.
 */
async function expectRefused(record: StateRecord, reason: DirectoryError['reason']): Promise<void> {
  const refused = verifyDirectoryIdentity(deps, record);
  await expect(refused).rejects.toBeInstanceOf(DirectoryError);
  await expect(refused).rejects.toMatchObject({ reason });
  expect(audited()).toMatchObject([{ type: 'server.directory_refused', serverId: record.serverId, outcome: 'denied', details: { cause: reason } }]);
  expect(JSON.stringify(audited())).not.toContain(dir);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-dirs-')));
  const audit = createAuditSink(join(dir, 'audit'), logger);
  deps = { store: createDefinitionStore(dir, policy), installRoot: root(), audit, log: logger };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('verifyDirectoryIdentity', () => {
  it('returns the paths of an unchanged record and nothing else', async () => {
    const record = await registered('alpha');
    await registered('beta');
    expect(await verifyDirectoryIdentity(deps, record)).toEqual({ install: root('alpha'), data: root('alpha'), working: root('alpha') });
  });

  it("refuses a directory replaced by a link to another server's directory", async () => {
    const record = await registered('alpha');
    await registered('beta');
    rmSync(root('alpha'), { recursive: true });
    symlinkSync(root('beta'), root('alpha'));
    await expectRefused(record, 'changed');
  });

  it('refuses another directory at the same path', async () => {
    const record = await registered('alpha');
    renameSync(root('alpha'), root('old'));
    mkdirSync(root('alpha'));
    await expectRefused(record, 'changed');
  });

  it("refuses a server whose directory may now hold another server's moved one", async () => {
    const record = await registered('alpha');
    await registered('beta');
    renameSync(root('beta'), root('alpha/child'));
    await expectRefused(record, 'claimed');
  });

  it('refuses a server while the record of another cannot be read', async () => {
    const record = await registered('alpha');
    await registered('beta');
    renameSync(root('beta'), root('alpha/child'));
    rmSync(join(dir, 'servers', 'beta.json'));
    mkdirSync(join(dir, 'servers', 'beta.json'));
    await expectRefused(record, 'claimed');
  });

  it('audits the refusal when the records cannot be listed', async () => {
    const record = await registered('alpha');
    rmSync(join(dir, 'servers'), { recursive: true });
    writeFileSync(join(dir, 'servers'), '');
    await expectRefused(record, 'claimed');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ serverId: 'alpha' }), expect.any(String));
  });

  it('refuses a directory that another registration now reaches', async () => {
    const record = await registered('alpha');
    await registered('beta');
    rmSync(root('beta'), { recursive: true });
    symlinkSync(root('alpha'), root('beta'));
    await expectRefused(record, 'claimed');
  });
});
