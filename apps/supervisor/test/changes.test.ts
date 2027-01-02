import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import type { Policy } from '@gsm/contract/launch';
import { Secret, spoolFileName, type Logger } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identifyDirectories } from '../src/directories/identity.ts';
import { createAuditSink, type AuditSink } from '../src/ipc/audit.ts';
import { auditTimeout } from '../src/lifecycle/stop-audit.ts';
import { createChangeLedger, type ChangeLedger } from '../src/registration/changes.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { createDefinitionStore, type DefinitionStore } from '../src/store/definitions.ts';
import { createOwedStore, type OwedStore } from '../src/store/owed.ts';
import { createSecretStore, type SecretStore } from '../src/store/secrets.ts';

/** While set, the directory sync of `servers/` fails. */
const fault = vi.hoisted(() => ({ serversSync: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      if (fault.serversSync && String(args[0]).endsWith('/servers')) throw Object.assign(new Error('injected'), { code: 'EIO' });
      return await real.open(...args);
    },
  };
});

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const policy: Policy = {
  runtimes: { java: '/usr/bin/java' },
  environment: [],
  caps: { memoryMb: 100, tasks: 10, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const registrationId = '11111111-1111-4111-8111-111111111111';
const actor = { serverId: 'alpha', userId: 'u1', role: 'admin', requestId: 'req-1' };
const registered = { ...actor, type: 'server.register', definitionHash: 'a'.repeat(64) } as const;
const removed = { ...registered, type: 'server.remove' } as const;

const none = { secrets: false, repairs: false };

let dir: string;
let store: DefinitionStore;
let secrets: SecretStore;
let owed: OwedStore;
let audit: AuditSink;
let ledger: ChangeLedger;

/** A supervisor started on the same state directory. */
function boot(): void {
  store = createDefinitionStore(join(dir, 'state'), policy);
  secrets = createSecretStore(join(dir, 'state'));
  owed = createOwedStore(join(dir, 'state'));
  audit = createAuditSink(join(dir, 'audit'), log, owed);
  ledger = createChangeLedger({ audit, owed, store, secrets, log });
}

const restart = async (): Promise<void> => {
  boot();
  await ledger.recoverAll(createKeyedLock());
};

/**
 * Stores `alpha` as the handlers do.
 * @param changeId - The change.
 * @param argument - What tells one definition from another.
 * @returns The definition hash.
 */
function save(changeId: string, argument = 'server.jar'): Promise<string> {
  const install = join(dir, 'roots/alpha');
  const registration: Registration = {
    definition: { executable: 'java', arguments: ['-jar', argument], workingDirectory: '.', environment: {}, limits: {}, ports: [], readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 }, stop: { kind: 'none' }, preStart: { kind: 'none' }, probe: { kind: 'none' }, expectedRestartExitCodes: [] },
    consoleFilter: { refuseInput: [], redactOutput: [] },
    directories: { install, data: install },
  };
  const directories = identifyDirectories(registration, join(dir, 'roots'));
  if (directories === undefined) throw new Error('not permitted');
  return store.save('alpha', { registrationId, registration, directories, changeId });
}

const lines = (): Record<string, unknown>[] =>
  existsSync(join(dir, 'audit'))
    ? readdirSync(join(dir, 'audit'))
        .flatMap((file) => readFileSync(join(dir, 'audit', file), 'utf8').split('\n').filter(Boolean))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
const owedFiles = (): string[] => (existsSync(join(dir, 'state/owed')) ? readdirSync(join(dir, 'state/owed')) : []);
/** Makes every append fail until {@link mend}. */
const breakAudit = (): void => { writeFileSync(join(dir, 'audit'), 'not a directory'); };
const mend = (): void => { rmSync(join(dir, 'audit')); };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-owed-')));
  for (const name of ['state', 'roots/alpha']) mkdirSync(join(dir, name), { recursive: true });
  boot();
});
afterEach(() => {
  fault.serversSync = false;
  rmSync(dir, { recursive: true, force: true });
});

describe('a supervisor that stops between a change and its audit line', () => {
  it('writes the line of a register, a changed register and a remove, once each', async () => {
    const once = [{ type: 'server.register', outcome: 'failure', requestId: 'req-1', details: { role: 'admin' } }];
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    await restart();
    expect(lines()).toMatchObject(once);
    await save((await ledger.begin(registered, registrationId, none)).id, 'other.jar');
    await restart();
    await restart();
    expect(lines()).toHaveLength(2);
    await ledger.begin(removed, registrationId, none);
    await store.remove('alpha');
    await restart();
    await restart();
    expect(lines().map((line) => line['type'])).toEqual(['server.register', 'server.register', 'server.remove']);
    expect(owedFiles()).toEqual([]);
    expect(audit.failing()).toBe(false);
  });

  it('writes nothing for a change that did not take effect', async () => {
    await ledger.begin(registered, registrationId, none);
    await restart();
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    await ledger.begin(removed, registrationId, none);
    await ledger.begin(registered, registrationId, { ...none, secrets: true });
    await restart();
    expect(lines()).toHaveLength(1);
    expect(owedFiles()).toEqual([]);
  });

  it('writes the line of a change that only reached the secrets', async () => {
    await ledger.begin(registered, registrationId, { ...none, secrets: true });
    await secrets.write('alpha', new Map([['rcon', new Secret('hunter2')]]));
    await restart();
    expect(lines()).toMatchObject([{ type: 'server.register', outcome: 'failure' }]);
    expect(JSON.stringify(lines())).not.toContain('hunter2');
  });

  it('writes the line of a repair that only reached the launch file', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    rmSync(join(dir, 'state/launch/alpha.json'));
    const repair = { ...none, repairs: true };
    await ledger.begin(registered, registrationId, repair);
    await restart();
    expect(lines()).toHaveLength(1);
    await ledger.begin(registered, registrationId, repair);
    const state = readFileSync(join(dir, 'state/servers/alpha.json'), 'utf8');
    await save('22222222-2222-4222-8222-222222222222');
    writeFileSync(join(dir, 'state/servers/alpha.json'), state);
    await restart();
    expect(lines()).toHaveLength(2);
  });

  it('ends a written line that lacks its newline, without writing it again', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    const [name] = owedFiles();
    const kept = readFileSync(join(dir, 'state/owed', name ?? ''), 'utf8');
    await change.done('success');
    const [file] = readdirSync(join(dir, 'audit'));
    const audited = join(dir, 'audit', file ?? '');
    const text = readFileSync(audited, 'utf8');
    writeFileSync(audited, text.slice(0, -1));
    writeFileSync(join(dir, 'state/owed', name ?? ''), kept);
    await restart();
    expect(readFileSync(audited, 'utf8')).toBe(text);
    // Cut inside the record: not written, so written again on its own line.
    writeFileSync(audited, text.slice(0, -2));
    writeFileSync(join(dir, 'state/owed', name ?? ''), kept);
    await restart();
    expect(readFileSync(audited, 'utf8').split('\n').filter((line) => line.endsWith('}}'))).toHaveLength(1);
  });

  it('does not write again a line that was written', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    const [name] = owedFiles();
    const kept = readFileSync(join(dir, 'state/owed', name ?? ''), 'utf8');
    await change.done('success');
    writeFileSync(join(dir, 'state/owed', name ?? ''), kept);
    await restart();
    expect(lines()).toMatchObject([{ outcome: 'success' }]);
    expect(owedFiles()).toEqual([]);
  });
});

describe('a change that could not be made durable', () => {
  const unconfirmed = async (): Promise<void> => {
    const change = await ledger.begin(registered, registrationId, none);
    fault.serversSync = true;
    await expect(save(change.id)).rejects.toThrow('injected');
    await change.done('failure');
    expect(audit.failing()).toBe(true);
  };

  it('is kept until it is confirmed, and reported again when it was lost', async () => {
    await unconfirmed();
    expect(owedFiles()).toHaveLength(1);
    rmSync(join(dir, 'state/servers/alpha.json'));
    fault.serversSync = false;
    await restart();
    await restart();
    expect(lines()).toMatchObject([{ outcome: 'failure' }, { outcome: 'failure', type: 'server.register', details: { lost: true } }]);
    expect(lines()).toHaveLength(2);
  });

  it('says nothing was lost when its line was about the secrets', async () => {
    const change = await ledger.begin(registered, registrationId, { ...none, secrets: true });
    const [name] = owedFiles();
    await secrets.write('alpha', new Map([['rcon', new Secret('hunter2')]]));
    const file = join(dir, 'state/owed', name ?? '');
    let kept = '';
    const drop = owed.drop.bind(owed);
    owed.drop = (serverId, key) => {
      kept = readFileSync(file, 'utf8');
      drop(serverId, key);
    };
    await change.done('failure');
    writeFileSync(file, kept);
    await restart();
    expect(lines()).toHaveLength(1);
    expect(owedFiles()).toEqual([]);
  });

  it('writes no line about a failed change before it has kept what the line is about', async () => {
    const change = await ledger.begin(registered, registrationId, { ...none, secrets: true });
    await secrets.write('alpha', new Map([['rcon', new Secret('hunter2')]]));
    owed.put = () => { throw new Error('injected'); };
    await change.done('failure');
    expect(lines()).toEqual([]);
    expect(audit.failing()).toBe(true);
    await restart();
    await restart();
    expect(lines()).toMatchObject([{ type: 'server.register', outcome: 'failure' }]);
    expect(lines()).toHaveLength(1);
    expect(JSON.stringify(lines())).not.toContain('lost');
  });

  it('refuses the next change while a written line cannot be retired', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    owed.drop = () => { throw new Error('injected'); };
    await change.done('success');
    expect(audit.failing()).toBe(true);
    await expect(ledger.recover('alpha')).rejects.toThrow('injected');
    await restart();
    expect(lines()).toHaveLength(1);
    expect(audit.failing()).toBe(false);
  });

  it('is confirmed after a restart when it survived, and not changed over before that', async () => {
    await unconfirmed();
    await expect(ledger.recover('alpha')).rejects.toThrow('injected');
    expect(audit.failing()).toBe(true);
    fault.serversSync = false;
    await restart();
    expect(lines()).toHaveLength(1);
    expect(owedFiles()).toEqual([]);
  });
});

describe('a line that cannot be written', () => {
  it('stays in health after later lines are written, and is written once', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    breakAudit();
    await change.done('success');
    mend();
    audit.refused({ code: 'conflict', status: 409 });
    expect(audit.failing()).toBe(true);
    await ledger.recover('alpha');
    await ledger.recover('alpha');
    expect(lines().filter((line) => line['type'] === 'server.register')).toMatchObject([{ outcome: 'success' }]);
    expect(lines()).toHaveLength(2);
    expect(audit.failing()).toBe(false);
  });

  it('is written at the next start, and health says so until it is', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    breakAudit();
    await change.done('success');
    await restart();
    expect(audit.failing()).toBe(true);
    mend();
    await restart();
    expect(lines()).toMatchObject([{ type: 'server.register', outcome: 'success' }]);
  });

  it('says when a missed stop deadline can neither be written nor kept', () => {
    breakAudit();
    writeFileSync(join(dir, 'state/owed'), 'not a directory');
    expect(audit.stopped({ type: 'server.stop', ...actor, outcome: 'failure', timedOut: true })).toBe(false);
    expect(audit.failing()).toBe(true);
  });

  it('does not take a missed stop deadline as recorded until it is written or kept', () => {
    const record = { serverId: 'alpha', lifecycle: 'stopping', op: { kind: 'stop', attemptId: '33333333-3333-4333-8333-333333333333', actor, deadline: '2000-01-01T00:00:00.000Z', phase: 'signalled' } } as unknown as Parameters<typeof auditTimeout>[1];
    const evidence = { unit: { activeState: 'active' }, processes: true, holder: 'absent' } as unknown as Parameters<typeof auditTimeout>[2];
    breakAudit();
    writeFileSync(join(dir, 'state/owed'), 'not a directory');
    expect(() => { auditTimeout({ audit }, record, evidence); }).toThrow('missed deadline');
    mend();
    rmSync(join(dir, 'state/owed'));
    auditTimeout({ audit }, record, evidence);
    auditTimeout({ audit }, record, evidence);
    expect(lines()).toMatchObject([{ id: '33333333-3333-4333-8333-333333333333', details: { timedOut: true } }]);
    expect(lines()).toHaveLength(1);
    expect(audit.failing()).toBe(false);
  });

  it('keeps a missed stop deadline, and writes it later, once', async () => {
    breakAudit();
    audit.stopped({ type: 'server.stop', ...actor, outcome: 'failure', timedOut: true });
    expect(audit.stopped({ type: 'server.stop', ...actor, outcome: 'success' })).toBe(false);
    mend();
    await restart();
    await restart();
    expect(lines()).toMatchObject([{ type: 'server.stop', details: { timedOut: true } }]);
    expect(lines()).toHaveLength(1);
  });

  it('writes a line that was neither written nor kept after the next one that is written', () => {
    breakAudit();
    writeFileSync(join(dir, 'state/owed'), 'not a directory');
    audit.stopped({ type: 'server.stop', ...actor, outcome: 'failure', timedOut: true });
    mend();
    audit.stopped({ type: 'server.stop', ...actor, outcome: 'success' });
    expect(lines()).toHaveLength(2);
    expect(lines().filter((line) => (line['details'] as { timedOut?: true }).timedOut === true)).toHaveLength(1);
    expect(audit.failing()).toBe(false);
  });

  it('writes a flushed deadline line once, whenever its watcher asks again', () => {
    const line = { type: 'server.stop', ...actor, outcome: 'failure', timedOut: true, id: '44444444-4444-4444-8444-444444444444' } as const;
    breakAudit();
    writeFileSync(join(dir, 'state/owed'), 'not a directory');
    expect(audit.stopped(line)).toBe(false);
    mend();
    audit.stopped({ type: 'server.stop', ...actor, outcome: 'success' });
    expect(audit.stopped(line)).toBe(true);
    expect(lines().filter(({ id }) => id === line.id)).toHaveLength(1);
  });

  it('keeps a secret change owed until its directory is flushed', async () => {
    const change = await ledger.begin(registered, registrationId, { ...none, secrets: true });
    await secrets.write('alpha', new Map([['rcon', new Secret('hunter2')]]));
    const flush = vi.spyOn(secrets, 'confirm').mockRejectedValueOnce(new Error('injected'));
    await change.done('failure');
    expect(owedFiles()).toHaveLength(1);
    await ledger.recover('alpha');
    expect(flush).toHaveBeenCalledTimes(2);
    expect(owedFiles()).toEqual([]);
    expect(lines()).toHaveLength(1);
  });

  it('says that a launch repair was lost', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    const change = await ledger.begin(registered, registrationId, { ...none, repairs: true });
    vi.spyOn(store, 'confirmLaunch').mockRejectedValueOnce(new Error('injected'));
    await change.done('failure');
    rmSync(join(dir, 'state/launch/alpha'), { force: true });
    rmSync(join(dir, 'state/launch/alpha.json'), { force: true });
    await restart();
    expect(lines().at(-1)).toMatchObject({ details: { lost: true } });
  });

  it('takes a save that wrote no definition as files only, though the state cannot be read', async () => {
    const change = await ledger.begin(registered, registrationId, { ...none, secrets: true });
    await secrets.write('alpha', new Map([['rcon', new Secret('hunter2')]]));
    vi.spyOn(store, 'read').mockRejectedValueOnce(new Error('injected'));
    vi.spyOn(secrets, 'confirm').mockRejectedValueOnce(new Error('injected'));
    await change.done('failure', false);
    await restart();
    expect(lines()).toHaveLength(1);
    expect(owedFiles()).toEqual([]);
  });

  it('keeps counting another server\'s line once the listing works again', async () => {
    const change = await ledger.begin({ ...registered, serverId: 'beta' }, registrationId, none);
    expect(change.id).toBeDefined();
    vi.spyOn(owed, 'list').mockImplementationOnce(() => {
      throw new Error('injected');
    });
    await ledger.recoverAll(createKeyedLock());
    await ledger.recover('alpha');
    expect(audit.failing()).toBe(true);
  });

  it('holds no change up over a success that is only to be delivered', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    breakAudit();
    expect(await change.done('success')).toBe(true);
    vi.spyOn(audit, 'confirm').mockImplementation(() => {
      throw new Error('injected');
    });
    await expect(ledger.recover('alpha')).resolves.toBeUndefined();
    expect(owedFiles()).toHaveLength(1);
  });

  it('marks an unwritten line of a change that did not survive', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    breakAudit();
    await change.done('failure');
    rmSync(join(dir, 'state', 'servers', 'alpha.json'));
    mend();
    await restart();
    expect(lines()).toMatchObject([{ outcome: 'failure', details: { lost: true } }]);
  });

  it('sees a repair however the policy has changed since', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    const strict = createDefinitionStore(join(dir, 'state'), { ...policy, runtimes: {} });
    expect(await strict.loadForStart('alpha')).toMatchObject({ ok: false });
    expect(await strict.isWhole('alpha')).toBe(true);
    rmSync(join(dir, 'state/launch/alpha.json'));
    expect(await strict.isWhole('alpha')).toBe(false);
  });

  it('says a deadline line is not kept when there is nowhere to keep it', () => {
    const alone = createAuditSink(join(dir, 'audit'), log);
    breakAudit();
    expect(alone.stopped({ type: 'server.stop', ...actor, outcome: 'failure', timedOut: true })).toBe(false);
  });

  it('leaves no temporary file behind an entry that cannot be replaced', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    const name = `alpha.${change.id}.json`;
    rmSync(join(dir, 'state/owed', name));
    mkdirSync(join(dir, 'state/owed', name));
    const entry = { serverId: 'alpha', event: { id: change.id } } as unknown as Parameters<OwedStore['put']>[1];
    expect(() => { owed.put(change.id, entry); }).toThrow();
    expect(readdirSync(join(dir, 'state/owed'))).toEqual([name]);
  });

  it('reports no lost repair when the repair was never made', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    rmSync(join(dir, 'state/launch/alpha.json'), { force: true });
    const change = await ledger.begin(registered, registrationId, { ...none, secrets: true, repairs: true });
    vi.spyOn(secrets, 'confirm').mockRejectedValueOnce(new Error('injected'));
    await change.done('failure', false);
    await restart();
    expect(lines()).toHaveLength(2);
    expect(JSON.stringify(lines())).not.toContain('"lost"');
    expect(owedFiles()).toEqual([]);
  });

  it('keeps the line of an automatic start, which no one will ask for again, until it can be written', async () => {
    const id = '66666666-6666-4666-8666-666666666666';
    const line = { ...actor, applyUpdate: false, outcome: 'success', handoff: 'done', attempt: { id, requestedAt: '2027-01-02T12:00:00.000Z' }, automatic: true, once: true } as const;
    breakAudit();
    expect(audit.started(line)).toBe(true);
    expect(audit.failing()).toBe(true);
    mend();
    await restart();
    expect(lines()).toMatchObject([{ id, type: 'server.start', actor: { type: 'system' } }]);
    expect(owed.list().lines).toHaveLength(0);
  });

  it('does not append a deadline line that a recovery has already written', () => {
    const line = { type: 'server.stop', ...actor, outcome: 'failure', timedOut: true, id: '55555555-5555-4555-8555-555555555555' } as const;
    breakAudit();
    expect(audit.stopped(line)).toBe(true);
    const [entry] = owed.list().lines;
    if (entry === undefined) throw new Error('nothing was kept');
    mend();
    const restarted = createAuditSink(join(dir, 'audit'), log, createOwedStore(join(dir, 'state')));
    restarted.write(entry.line.event);
    expect(restarted.stopped(line)).toBe(true);
    expect(lines().filter(({ id }) => id === line.id)).toHaveLength(1);
  });

  it('knows a line was written although the spool file has since gone', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    fault.serversSync = true;
    await change.done('failure');
    fault.serversSync = false;
    rmSync(join(dir, 'audit'), { recursive: true });
    rmSync(join(dir, 'state/servers'), { recursive: true });
    await restart();
    expect(lines()).toMatchObject([{ details: { lost: true } }]);
  });

  it('clears the health of an entry that becomes readable again', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    const [name] = owedFiles();
    audit.owing(name as string);
    await ledger.recover('alpha');
    expect(audit.failing()).toBe(false);
  });

  it('retries the removal of an entry whose file is gone but not flushed', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    const drop = owed.drop.bind(owed);
    const failing = vi.spyOn(owed, 'drop').mockImplementation((serverId, key) => {
      drop(serverId, key);
      throw new Error('injected');
    });
    await change.done('success');
    expect(audit.failing()).toBe(true);
    await expect(ledger.recover('alpha')).rejects.toThrow('injected');
    failing.mockRestore();
    await ledger.recover('alpha');
    expect(audit.failing()).toBe(false);
    expect(lines()).toHaveLength(1);
  });

  it('writes nothing for an unchanged registration whose cancellation was lost', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    const change = await ledger.begin(registered, registrationId, { ...none, unchanged: true });
    await save(change.id);
    owed.drop = () => { throw new Error('injected'); };
    change.cancel();
    await restart();
    expect(lines()).toHaveLength(1);
    expect(owedFiles()).toEqual([]);
  });

  it('starts, and changes nothing, while the ledger cannot be listed', async () => {
    writeFileSync(join(dir, 'state/owed'), 'not a directory');
    await restart();
    expect(audit.failing()).toBe(true);
    await expect(ledger.recover('alpha')).rejects.toThrow();
    rmSync(join(dir, 'state/owed'));
    await ledger.recover('alpha');
    expect(audit.failing()).toBe(false);
  });

  it('says when a success can be neither written nor kept', async () => {
    const change = await ledger.begin(registered, registrationId, none);
    await save(change.id);
    breakAudit();
    owed.put = () => { throw new Error('injected'); };
    await expect(change.done('success')).resolves.toBe(false);
  });

  it('makes a repaired launch file durable before it forgets the repair', async () => {
    await save((await ledger.begin(registered, registrationId, none)).id);
    await restart();
    await ledger.begin(registered, registrationId, { ...none, repairs: true });
    const confirmed = vi.spyOn(store, 'confirmLaunch');
    await ledger.recover('alpha');
    expect(confirmed).toHaveBeenCalledWith('alpha');
    await store.confirmLaunch('beta');
  });

  it('lets a server be changed while a line with a known outcome cannot be delivered', async () => {
    breakAudit();
    audit.stopped({ type: 'server.stop', ...actor, outcome: 'failure', timedOut: true });
    await ledger.recover('alpha');
    expect(audit.failing()).toBe(true);
    expect(owedFiles()).toHaveLength(1);
  });

  it('refuses to change a server over an entry that cannot be read', async () => {
    mkdirSync(join(dir, 'state/owed'), { recursive: true });
    writeFileSync(join(dir, 'state/owed/alpha.11111111-1111-4111-8111-111111111111.json'), 'not json');
    await expect(ledger.recover('alpha')).rejects.toThrow();
    await ledger.recover('beta');
    await restart();
    expect(audit.failing()).toBe(true);
    expect(owedFiles()).toHaveLength(1);
  });
});

describe('a line that cannot be read back', () => {
  it('shows in health until the file is read again', () => {
    const line = { id: registrationId, occurredAt: new Date().toISOString(), source: 'supervisor', type: 'server.start', actor: { type: 'user', id: 'u1' }, outcome: 'success' } as const;
    const file = join(dir, 'audit', spoolFileName(line.occurredAt));
    mkdirSync(file, { recursive: true });
    expect(() => audit.confirm(line)).toThrow();
    expect(audit.failing()).toBe(true);
    rmSync(file, { recursive: true });
    expect(audit.write(line)).toBe(true);
    expect(audit.confirm(line)).toBe(true);
    expect(audit.failing()).toBe(false);
  });
});
