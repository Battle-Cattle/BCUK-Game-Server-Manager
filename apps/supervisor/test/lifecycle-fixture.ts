import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration, ServerStateReport } from '@gsm/contract';
import { loadPolicy, type HolderRecord, type Policy } from '@gsm/contract/launch';
import { vi } from 'vitest';
import { identifyDirectories } from '../src/directories/identity.ts';
import { readBootId } from '../src/identity/proc.ts';
import { createIdentitySources } from '../src/identity/sources.ts';
import { createAuditSink, type AuditSink } from '../src/ipc/audit.ts';
import { stateHandlers } from '../src/lifecycle/handlers.ts';
import { startHandlers, type StartDeps } from '../src/lifecycle/start.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { createDefinitionStore, type DefinitionStore } from '../src/store/definitions.ts';
import type { SystemctlClient, SystemctlOutcome, UnitShow } from '../src/systemd/client.ts';
import { createFakeSystemctl, type FakeSystemctl } from './fake-systemctl.ts';
import type { Logger } from '@gsm/contract/runtime';

export const uid = process.getuid?.() ?? 0;
export const UNIT = 'gsm-server@alpha.service';
export const REGISTRATION = '11111111-1111-4111-8111-111111111111';
export const OTHER = '33333333-3333-4333-8333-333333333333';
export const RUN = 'b'.repeat(32);
export const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
export const RUNNING_GAME = 'setInterval(() => {}, 1000)';
const holderMain = join(import.meta.dirname, '../src/holder/main.ts');
export const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), fatal: vi.fn() };
/** The mock as the logger the code takes; asserted once, where no parameter type is there to accept the mock itself. */
export const logger = log as unknown as Logger;

export let dir: string;
export let policy: Policy;
export let store: DefinitionStore;
export let audit: AuditSink;
export let fake: FakeSystemctl;
/** Ends the watching of starts when a test is over. */
let ending: AbortController;

export const install = (): string => join(dir, 'roots', 'alpha');

export const registrationOf = (change: Partial<Registration['definition']> = {}): Registration => ({
  definition: {
    executable: 'node',
    arguments: ['-e', RUNNING_GAME],
    workingDirectory: '.',
    environment: {},
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
    stop: { kind: 'none' },
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
    expectedRestartExitCodes: [],
    ...change,
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
  directories: { install: install(), data: install() },
});

/**
 * Registers `alpha`.
 * @param change - What its definition holds beyond the defaults.
 */
export async function register(change: Partial<Registration['definition']> = {}): Promise<void> {
  const registration = registrationOf(change);
  const directories = identifyDirectories(registration, join(dir, 'roots'));
  if (directories === undefined) throw new Error('not permitted');
  await store.save('alpha', { registrationId: REGISTRATION, registration, directories });
}

/** Makes the directories, policy, store and fake systemd of one test. */
export async function setUp(): Promise<void> {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-start-')));
  for (const name of ['roots/alpha', 'state', 'game']) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, 'launcher'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(dir, 'bare'), 'echo ran\n', { mode: 0o755 });
  const runtimes = { sh: '/bin/sh', node: process.execPath, script: join(dir, 'launcher'), bare: join(dir, 'bare'), gone: join(dir, 'gone') };
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes }), { mode: 0o600 });
  policy = loadPolicy(join(dir, 'policy.json'), uid);
  store = createDefinitionStore(join(dir, 'state'), policy);
  audit = createAuditSink(join(dir, 'audit'), logger);
  const env = { GSM_STATE_DIR: join(dir, 'state'), GSM_GAME_STATE_DIR: join(dir, 'game'), GSM_POLICY_PATH: join(dir, 'policy.json'), GSM_CONSOLE_DIR: dir };
  const code = `import(${JSON.stringify(holderMain)}).then((holder) => holder.run(['alpha'], process.env, ${String(uid)})).then((status) => process.exit(status))`;
  fake = createFakeSystemctl(() => ({ command: process.execPath, args: ['--conditions=gsm-source', '-e', code], env }));
  await register();
  ending = new AbortController();
  vi.clearAllMocks();
}

/** Ends every watcher and process of the test and removes its files. */
export async function tearDown(): Promise<void> {
  ending.abort();
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
}

export const depsOf = (change: Partial<StartDeps> = {}): StartDeps & { readonly consoleDir: string } => ({
  consoleDir: dir,
  store,
  systemctl: fake,
  gameStateDir: join(dir, 'game'),
  policy,
  installRoot: join(dir, 'roots'),
  audit,
  log: logger,
  serverLock: createKeyedLock(),
  sources: createIdentitySources({ systemctl: change.systemctl ?? fake, consoleDir: dir }),
  signal: ending.signal,
  watching: new Set<string>(),
  pollReadyMs: 50,
  readyGraceMs: 100,
  ...change,
});

/**
 * Asks for `alpha` to be started.
 * @param deps - What the operation works with.
 * @param extra - What the request holds beyond the server and actor.
 * @returns The handler's answer.
 */
export const start = (deps: StartDeps = depsOf(), extra: object = {}): Promise<ServerStateReport> =>
  startHandlers(deps).start?.({ serverId: 'alpha', actor, ...extra }) as Promise<ServerStateReport>;

export const state = (deps: StartDeps = depsOf()): Promise<ServerStateReport> => stateHandlers(deps).getState?.({ serverId: 'alpha' }) as Promise<ServerStateReport>;
export const record = async (): Promise<Record<string, unknown>> => ({ ...(await store.read('alpha')) });
export const startFile = (): Record<string, unknown> => JSON.parse(readFileSync(join(dir, 'state/start/alpha.json'), 'utf8')) as Record<string, unknown>;
export const runs = (): string[] => readdirSync(join(dir, 'game/runs/alpha'));
export const audited = (type = 'server.start'): Record<string, unknown>[] =>
  (existsSync(join(dir, 'audit')) ? readdirSync(join(dir, 'audit')) : [])
    .flatMap((file) => readFileSync(join(dir, 'audit', file), 'utf8').split('\n').filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line['type'] === type);

export const unit = (change: Partial<UnitShow> = {}): UnitShow => ({ activeState: 'inactive', subState: 'dead', result: 'success', invocationId: '', controlGroup: '', ...change });
/**
 * `CLOCK_MONOTONIC` in microseconds, as systemd gives a unit's last start.
 * @param offsetUs - How far from now.
 * @returns The time.
 */
export const monotonic = (offsetUs = 0): string => String(process.hrtime.bigint() / 1000n + BigInt(offsetUs));
export const active = unit({ activeState: 'active', subState: 'running', invocationId: RUN });

/** A `systemctl` that only says what a test tells it to. */
export interface Script {
  shown: UnitShow | undefined;
  outcome: SystemctlOutcome;
  /** What happens while the unit is being started. */
  onStart?: (startId: string) => Promise<void> | void;
  starts: number;
}

/**
 * @param script - What it says.
 * @returns The client.
 */
export const scripted = (script: Script): SystemctlClient => ({
  show: () => Promise.resolve(script.shown),
  start: async () => {
    script.starts += 1;
    await script.onStart?.((await store.read('alpha'))?.op?.startId ?? '');
    return script.outcome;
  },
  kill: () => Promise.resolve('failed'),
});

export const script = (change: Partial<Script> = {}): Script => ({ shown: unit(), outcome: 'done', starts: 0, ...change });

/**
 * Writes a holder's record.
 * @param startId - The start.
 * @param change - What it holds beyond the required fields.
 */
export async function holderRecord(startId: string, change: Partial<HolderRecord> = {}): Promise<void> {
  mkdirSync(join(dir, 'game/runs/alpha'), { recursive: true });
  const full: HolderRecord = {
    schemaVersion: 1,
    serverId: 'alpha',
    startId,
    definitionHash: (await store.read('alpha'))?.definitionHash ?? '',
    bootId: await readBootId(),
    holder: { pid: 4242, startTicks: '1', executable: { device: '1', inode: '1' } },
    preStart: 'none',
    ...change,
  };
  writeFileSync(join(dir, 'game/runs/alpha', `${startId}.json`), JSON.stringify(full));
}

/**
 * @param argv - The command line it ran; the registered one by default.
 * @returns A game identity that no longer runs.
 */
export const goneGame = (argv: string[] = [process.execPath, '-e', RUNNING_GAME]): NonNullable<HolderRecord['game']> => ({
  pid: 4243,
  startTicks: '1',
  executable: { device: '1', inode: '1' },
  argv,
});

export const EXIT = { at: '2026-12-27T10:00:00.000Z', code: 1 };
export const refused = (code: string): object => ({ code });
