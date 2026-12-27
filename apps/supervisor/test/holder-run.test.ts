import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HolderRecord } from '@gsm/contract/launch';
import { createLogger } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGame, type OpenedLaunch } from '../src/holder/run.ts';
import * as proc from '../src/identity/proc.ts';
import { createFileAtomically } from '../src/store/files.ts';

vi.mock('../src/identity/proc.ts', async (original) => {
  const real = await original<typeof proc>();
  return { ...real, identifyOwnProcess: vi.fn(real.identifyOwnProcess) };
});

// A game that runs for the time given, then exits 8.
const launch = (ms: number): OpenedLaunch => ({
  spec: { executable: process.execPath, args: ['-e', `setTimeout(() => process.exit(8), ${String(ms)})`], environment: {}, workingDirectory: '.', shell: false },
  cwd: tmpdir(),
});

describe('recording a run', () => {
  let written: Partial<HolderRecord>[];
  beforeEach(() => {
    written = [];
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A record that refuses the first writes of one field.
  const flaky = (field: 'game' | 'exit', failures: number): Parameters<typeof runGame>[1] => {
    let left = failures;
    return {
      confirm: () => Promise.resolve(),
      add: (change) => {
        if (field in change && left-- > 0) return Promise.reject(new Error('disk full'));
        written.push(change);
        return Promise.resolve();
      },
    };
  };
  const run = (ms: number, record: Parameters<typeof runGame>[1], log = createLogger('test', 'info')): ReturnType<typeof runGame> => runGame(launch(ms), record, () => undefined, log);

  it.each(['game', 'exit'] as const)('tries again when the %s cannot be written', async (field) => {
    expect(await run(1000, flaky(field, 1))).toMatchObject({ exit: { code: 8 }, recorded: true });
    expect(written.map((change) => Object.keys(change))).toEqual([['game'], ['exit']]);
  });

  it('tries again while a running game cannot be identified, and says so', async () => {
    vi.mocked(proc.identifyOwnProcess).mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
    const log = createLogger('test', 'info');
    const warn = vi.spyOn(log, 'warn');
    await run(2000, flaky('game', 0), log);
    expect(written[0]).toHaveProperty('game');
    expect(warn).toHaveBeenCalledWith({ pid: expect.any(Number) as number }, 'the game cannot be identified yet');
  }, 20_000);

  it('stops trying for the game once it has ended', async () => {
    vi.mocked(proc.identifyOwnProcess).mockReturnValue(undefined);
    expect(await run(300, flaky('game', 0))).toMatchObject({ recorded: true });
    expect(written.map((change) => Object.keys(change))).toEqual([['exit']]);
    vi.mocked(proc.identifyOwnProcess).mockReset();
  });

  it('stops reading in time even while the identity is still being written', async () => {
    // Something the game leaves behind writes to its output well after the drain has given up.
    const late = `setTimeout(() => process.stdout.write('late'), 3500)`;
    const game = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { stdio: 'inherit', detached: true }).unref(); process.stdout.write('bye\\n')`;
    const lines: string[] = [];
    let identified = false;
    const slow: Parameters<typeof runGame>[1] = {
      confirm: () => Promise.resolve(),
      add: (change) => {
        if (!('game' in change)) return Promise.resolve();
        identified = true;
        return new Promise((done) => setTimeout(done, 5000));
      },
    };
    const started = launch(0);
    await runGame({ ...started, spec: { ...started.spec, args: ['-e', game] } }, slow, (line) => lines.push(line), createLogger('test', 'info'));
    expect(identified).toBe(true);
    expect(lines).toEqual(['bye']);
  }, 20_000);

  it('gives up on the exit after a few tries', async () => {
    expect(await run(100, flaky('exit', Number.POSITIVE_INFINITY))).toMatchObject({ exit: { code: 8 }, recorded: false });
  }, 20_000);
});

describe('creating a file another writer is also at', () => {
  it("leaves the other writer's temporary file alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsm-create-'));
    try {
      writeFileSync(join(dir, 'a.json'), 'first');
      writeFileSync(join(dir, 'a.json.other.tmp'), 'in flight');
      await expect(createFileAtomically(join(dir, 'a.json'), 'second', 0o640)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(readdirSync(dir).sort()).toEqual(['a.json', 'a.json.other.tmp']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
