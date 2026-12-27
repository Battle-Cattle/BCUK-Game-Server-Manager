import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Registration } from '@gsm/contract';
import { definitionHash, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { askHolder } from '../src/holder/client.ts';
import { holderSocketPath } from '../src/holder/socket-path.ts';
import { createIdentitySources } from '../src/identity/sources.ts';
import { unitName, verifyRun, type Expected, type IdentitySources } from '../src/identity/verify.ts';
import { createSystemctlClient } from '../src/systemd/client.ts';
import { createFakeSystemctl, type FakeSystemctl } from './fake-systemctl.ts';

const uid = process.getuid?.() ?? 0;
const START = '11111111-1111-4111-8111-111111111111';
const UNIT = unitName('alpha');
const GAME = 'setTimeout(() => process.exit(9), 30000)';
const registration: Registration = {
  definition: {
    executable: 'node',
    arguments: ['-e', GAME],
    workingDirectory: '.',
    environment: {},
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 1000 },
    stop: { kind: 'none' },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
  directories: { install: '', data: '' },
};

describe('the identity sources', () => {
  let dir: string;
  let fake: FakeSystemctl;
  let sources: IdentitySources;
  let state: StateRecord;
  let expected: Expected;
  let server: Server | undefined;
  let handOver: (startId: string) => void;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-src-')));
    const install = join(dir, 'install');
    for (const name of ['install', 'state/launch', 'state/start', 'game']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes: { node: process.execPath } }), { mode: 0o600 });
    const { dev, ino } = statSync(install, { bigint: true });
    const directory = { path: install, device: String(dev), inode: String(ino) };
    const registered = { ...registration, directories: { install, data: install } };
    const hash = definitionHash(registered);
    writeFileSync(join(dir, 'state/launch/alpha.json'), JSON.stringify({ schemaVersion: 1, serverId: 'alpha', definitionHash: hash, registration: registered }));
    handOver = (startId) => {
      writeFileSync(
        join(dir, 'state/start/alpha.json'),
        JSON.stringify({ schemaVersion: 1, serverId: 'alpha', startId, definitionHash: hash, directories: { install: directory, data: directory, working: directory }, applyUpdate: false }),
      );
    };
    handOver(START);
    const env = { GSM_STATE_DIR: join(dir, 'state'), GSM_GAME_STATE_DIR: join(dir, 'game'), GSM_POLICY_PATH: join(dir, 'policy.json'), GSM_CONSOLE_DIR: dir };
    // The holder as systemd runs it. Only the policy file's owner differs from production.
    const entry = fileURLToPath(new URL('../src/holder/main.ts', import.meta.url));
    const script = `process.exit(await (await import(${JSON.stringify(entry)})).run(['alpha'], process.env, ${String(uid)}))`;
    fake = createFakeSystemctl(() => ({ command: process.execPath, args: ['--conditions=gsm-source', '--input-type=module', '-e', script], env }));
    sources = createIdentitySources({ systemctl: fake, consoleDir: dir });
    state = {
      schemaVersion: 1,
      serverId: 'alpha',
      registrationId: START,
      definitionHash: hash,
      registration: registered,
      lifecycle: 'running',
      desired: 'running',
      stateSince: '2026-12-23T00:00:00.000Z',
      directories: { install: directory, data: directory, working: directory },
    };
    expected = { argv: [process.execPath, '-e', GAME], gameUid: uid, supervisorUid: uid, stopTimedOut: false };
    server = undefined;
  });
  afterEach(async () => {
    await fake.close();
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Starts the unit and records the run from what the real sources say of it, as the lifecycle will.
  const started = async (): Promise<RunRecord> => {
    expect(await fake.start(UNIT)).toBe('done');
    let attestation = await sources.attest('alpha');
    while (attestation === undefined) {
      await new Promise((done) => setTimeout(done, 50));
      attestation = await sources.attest('alpha');
    }
    const unit = await sources.unit(UNIT);
    const startTicks = async (pid: number): Promise<string> => (await sources.process(pid))?.startTicks ?? '';
    const { holder, game } = attestation;
    return {
      unit: UNIT,
      runId: unit?.runId ?? '',
      startId: START,
      bootId: await sources.bootId(),
      holder: { pid: holder.pid, executable: holder.executable, startTicks: await startTicks(holder.pid) },
      game: { pid: game.pid, executable: game.executable, startTicks: await startTicks(game.pid) },
      workingDirectory: state.directories.working,
      definitionHash: state.definitionHash,
      startedAt: new Date().toISOString(),
      supervisorUid: uid,
    };
  };

  it('verifies a run from the real holder\'s attestation', async () => {
    const run = await started();
    expect(await verifyRun({ ...state, run }, sources, expected)).toEqual({ ok: true, run });
  }, 20_000);

  it('does not verify an attestation that differs from the record, or a run that has been replaced', async () => {
    const run = await started();
    const other = { ...run.game, executable: { ...run.game.executable, inode: '1' } };
    expect(await verifyRun({ ...state, run: { ...run, game: other } }, sources, expected)).toEqual({ ok: false, reason: 'executable' });
    expect(await verifyRun({ ...state, run }, sources, { ...expected, argv: [process.execPath, '-e', 'other'] })).toEqual({ ok: false, reason: 'command' });
    await fake.kill(UNIT);
    // The game can outlive the holder by a moment, and a start over it would be refused.
    while ((await fake.show(UNIT))?.controlGroup !== '') await new Promise((done) => setTimeout(done, 20));
    // Every start has its own ID: the holder runs none twice.
    handOver('22222222-2222-4222-8222-222222222222');
    await started();
    expect(await verifyRun({ ...state, run }, sources, expected)).toEqual({ ok: false, reason: 'run-id' });
  }, 20_000);

  it('takes a `systemctl` it cannot read as a mismatch', async () => {
    const run = await started();
    const broken = createIdentitySources({ systemctl: createSystemctlClient({ command: [join(dir, 'none')] }), consoleDir: dir });
    expect(await broken.unit(UNIT)).toBeUndefined();
    expect(await verifyRun({ ...state, run }, broken, expected)).toEqual({ ok: false, reason: 'unit' });
  }, 20_000);

  // A stand-in for the holder's socket, answering every request the same way.
  const answer = async (status: number, body: unknown): Promise<void> => {
    server = createServer((_, response) => {
      response.writeHead(status, { connection: 'close' });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((listening) => server?.listen(holderSocketPath(dir, 'alpha'), listening));
  };
  const part = { pid: 100, startTicks: '1', executable: { device: '1', inode: '2' } };
  const attested = { protocol: { major: 1, minor: 0 }, startId: START, holder: part, childPid: 101, game: { ...part, pid: 101, argv: ['game'] } };

  it('takes what a holder of its own major attests', async () => {
    await answer(200, attested);
    expect(await sources.attest('alpha')).toEqual({ holder: part, game: attested.game });
  });

  it.each<[string, number, unknown]>([
    ['another protocol major', 200, { ...attested, protocol: { major: 2, minor: 0 } }],
    ['no game, only a child to wait for', 200, { protocol: attested.protocol, startId: START, holder: part, childPid: 101 }],
    ['something else', 200, { hello: true }],
    ['a refusal', 426, { error: { code: 'unsupported-version', message: 'no', supported: { major: 2, minor: 0 } } }],
  ])('takes nothing from an answer with %s', async (_, status, body) => {
    await answer(status, body);
    expect((await askHolder(holderSocketPath(dir, 'alpha'), 'attest', {}, 5000)).kind).not.toBe('gone');
    expect(await sources.attest('alpha')).toBeUndefined();
  });

  it('takes nothing when no holder listens', async () => {
    expect(await sources.attest('alpha')).toBeUndefined();
  });
});
