import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { RULE_TEXT } from '../scripts/host-probe/names.ts';
import { need, NotRun, runAll, type Check, type Host } from '../scripts/host-probe/report.ts';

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
