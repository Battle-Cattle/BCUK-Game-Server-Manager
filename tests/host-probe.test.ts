import { closeSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { present, probeHost, rootOnly } from '../scripts/host-probe/host.ts';
import { gracefulStory } from '../scripts/host-probe/lifecycle.ts';
import { takeLock } from '../scripts/host-probe/lock.ts';
import { RULE_TEXT } from '../scripts/host-probe/names.ts';
import { reachedShutdown } from '../scripts/host-probe/reboot.ts';
import { need, NotRun, runAll, type Check, type Host } from '../scripts/host-probe/report.ts';
import { halt, run, sleep, unlessHalted } from '../scripts/host-probe/system.ts';

// A check that does what `run` does.
const check = (id: string, run: () => void): Check => ({
  id,
  title: id,
  fallback: 'a fallback',
  run: () => Promise.resolve().then(run),
});

// A host that records what was done to it.
function host(setUp: () => Promise<void> = () => Promise.resolve(), left: string[] = []): Host & { tornDown: () => number } {
  let count = 0;
  const tearDown = (): Promise<string[]> => {
    count += 1;
    return Promise.resolve(left);
  };
  return { setUp, tearDown, tornDown: () => count };
}

const passes = check('A', () => undefined);
const fails = check('B', () => {
  need(false, 'broken');
});
const skipped = check('C', () => {
  throw new NotRun('not here');
});

describe('host probe runner', () => {
  it('prints pass, fail or not run for each check, carries on after a failure and cleans up', async () => {
    const out: string[] = [];
    const target = host();
    await expect(runAll([fails, passes, skipped], target, (text) => out.push(text))).resolves.toBe(false);
    expect(out.map((text) => text.split('\n')[0])).toEqual(['FAIL    B  B', 'PASS    A  A', 'NOT RUN C  C', 'Cleaned up.']);
    expect(out[0]).toContain('If it fails: a fallback');
    expect(target.tornDown()).toBe(1);
  });

  it('marks every check not run and still cleans up when the set-up fails', async () => {
    const out: string[] = [];
    const target = host(() => Promise.reject(new Error('no systemd')));
    await expect(runAll([passes], target, (text) => out.push(text))).resolves.toBe(false);
    expect(out).toEqual(['Set-up failed: no systemd', 'NOT RUN A  A', 'Cleaned up.']);
    expect(target.tornDown()).toBe(1);
  });

  it('fails the run when something could not be removed', async () => {
    const out: string[] = [];
    await expect(runAll([passes], host(undefined, ['user gsmprobe-sup']), (text) => out.push(text))).resolves.toBe(false);
    expect(out.at(-1)).toContain('NOT CLEANED UP');
  });
});

describe('host probe safety', () => {
  it('takes a parent directory only where only root can change it', () => {
    expect(rootOnly('/usr')).toBe(true);
    for (const path of ['/tmp', '/dev/null', '/no-such-directory']) expect(rootOnly(path)).toBe(false);
  });

  it('counts a symbolic link that leads nowhere as something there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsmprobe-'));
    const link = join(dir, 'link');
    try {
      expect(present(link)).toBe(false);
      symlinkSync(join(dir, 'nowhere'), link);
      expect(present(link)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets one holder at a time take the lock, and frees it when the holder lets go', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsmprobe-'));
    const lock = join(dir, 'lock');
    try {
      const held = takeLock(lock);
      expect(held).toBeDefined();
      expect(takeLock(lock)).toBeUndefined();
      // The kernel does the same when a holder dies.
      closeSync(held ?? -1);
      const next = takeLock(lock);
      expect(next).toBeDefined();
      closeSync(next ?? -1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes nothing when its own set-up was refused', async () => {
    const out: string[] = [];
    const refused: Host = { setUp: () => Promise.reject(new Error('already exists')), tearDown: probeHost().tearDown };
    await expect(runAll([passes], refused, (text) => out.push(text))).resolves.toBe(false);
    expect(out.at(-1)).toContain('Nothing was removed');
  });

  it('lets nothing that was under way go further once halted, after its commands have ended', async () => {
    const reached: string[] = [];
    void run('sleep', ['0.2']).then(() => reached.push('command'));
    void sleep(10).then(() => reached.push('wait'));
    // As a socket answer arriving during the clean-up would.
    let answer: () => void = () => undefined;
    void unlessHalted(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    ).then(() => reached.push('socket'));
    await halt();
    answer();
    await expect(run('true', [])).resolves.toMatchObject({ code: 0 });
    await sleep(50);
    expect(reached).toEqual([]);
  });
});

describe('host probe verdicts', () => {
  const good = ['game-saved', 'game-exit', 'execstop-done', 'holder-sigterm'];

  it('passes G8 only when the stop helper finished before any signal', () => {
    const judge = (seen: string[]) => (): void => {
      gracefulStory(seen);
    };
    expect(judge(good)).not.toThrow();
    expect(judge(['game-saved', 'game-exit', 'holder-sigterm', 'execstop-done'])).toThrow('signalled before');
    expect(judge(['game-saved', 'game-exit', 'holder-sigterm'])).toThrow('no execstop-done');
  });

  it('does not take a request to reboot for a shutdown', () => {
    expect(reachedShutdown('systemd-logind: System is rebooting.\nsystemd: Shutting down.')).toBe(false);
    expect(reachedShutdown('systemd[1]: Reached target reboot.target - System Reboot.')).toBe(true);
    expect(reachedShutdown('systemd-journald[300]: Journal stopped')).toBe(true);
  });
});

describe('host probe polkit rule', () => {
  const answer = (user: string, unit: string, verb: string): unknown => {
    let rule: ((action: object, subject: object) => unknown) | undefined;
    const polkit = {
      Result: { YES: 'yes', NO: 'no', NOT_HANDLED: 'unhandled' },
      addRule: (added: typeof rule) => {
        rule = added;
      },
    };
    // The text the probe installs, run as polkit would run it.
    runInNewContext(RULE_TEXT, { polkit });
    const values: Record<string, string> = { unit, verb };
    return rule?.({ id: 'org.freedesktop.systemd1.manage-units', lookup: (key: string) => values[key] }, { user });
  };

  it('allows only start, stop and kill of server units, and leaves other users alone', () => {
    for (const verb of ['start', 'stop', 'kill']) expect(answer('gsmprobe-sup', 'gsmprobe-server@g1.service', verb)).toBe('yes');
    expect(answer('gsmprobe-sup', 'gsmprobe-server@g1.service', 'restart')).toBe('no');
    expect(answer('gsmprobe-sup', 'gsmprobe-server@Bad_ID.service', 'start')).toBe('no');
    expect(answer('gsmprobe-sup', 'ssh.service', 'stop')).toBe('no');
    expect(answer('someone', 'ssh.service', 'stop')).toBe('unhandled');
  });
});
