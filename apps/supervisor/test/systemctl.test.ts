import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSystemctlClient, type SystemctlClient } from '../src/systemd/client.ts';
import { createFakeSystemctl, type FakeSystemctl } from './fake-systemctl.ts';

const UNIT = 'gsm-server@alpha.service';
const INVOCATION = '0123456789abcdef0123456789abcdef';
const ANSWER = ['ActiveState=active', 'SubState=running', 'Result=success', `InvocationID=${INVOCATION}`, 'ControlGroup=/gsm.slice/gsm-server@alpha.service'];

describe('the systemctl client', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-systemctl-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A program in systemctl's place that notes how it was called and then does what the script says.
  const client = (script: string, timeoutMs?: number): SystemctlClient => {
    const path = join(dir, 'systemctl.js');
    writeFileSync(path, `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'args'))}, JSON.stringify(process.argv.slice(2)));\n${script}`);
    return createSystemctlClient({ command: [process.execPath, path], ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  };
  const answering = (lines: readonly string[]): SystemctlClient => client(`process.stdout.write(${JSON.stringify(`${lines.join('\n')}\n`)});`);
  const called = (): unknown => JSON.parse(readFileSync(join(dir, 'args'), 'utf8'));

  it('reads what `show` says of a unit, asking for exactly those properties', async () => {
    expect(await answering(ANSWER).show(UNIT)).toEqual({
      activeState: 'active',
      subState: 'running',
      result: 'success',
      invocationId: INVOCATION,
      controlGroup: '/gsm.slice/gsm-server@alpha.service',
    });
    expect(called()).toEqual(['--no-ask-password', 'show', '--property=ActiveState,SubState,Result,InvocationID,ControlGroup,InactiveExitTimestampMonotonic', '--', UNIT]);
  });

  it.each(['0', '123456789'])('reads %s as when the unit last started, on the monotonic clock', async (value) => {
    const answer = await answering([...ANSWER, `InactiveExitTimestampMonotonic=${value}`]).show(UNIT);
    expect(answer?.lastStartedMonotonicUs).toBe(value);
  });

  it.each(['', 'n/a', '-1', '1.5'])('reads no last start from %j, and the rest as usual', async (value) => {
    const answer = await answering([...ANSWER, `InactiveExitTimestampMonotonic=${value}`]).show(UNIT);
    expect(answer).toMatchObject({ activeState: 'active' });
    expect(answer).not.toHaveProperty('lastStartedMonotonicUs');
  });

  it('reads a unit that has never run', async () => {
    const never = ['ActiveState=inactive', 'SubState=dead', 'Result=success', 'InvocationID=', 'ControlGroup='];
    expect(await answering(never).show(UNIT)).toMatchObject({ activeState: 'inactive', invocationId: '', controlGroup: '' });
  });

  it.each<[string, readonly string[]]>([
    ['no output', []],
    ['a missing property', ANSWER.slice(1)],
    ['a property not asked for', [...ANSWER, 'MainPID=1']],
    ['another property in its place', [...ANSWER.slice(1), 'MainPID=1']],
    ['an unknown state', ['ActiveState=sleeping', ...ANSWER.slice(1)]],
    ['a malformed invocation ID', [...ANSWER.slice(0, 3), 'InvocationID=xyz', ...ANSWER.slice(4)]],
    ['a cgroup that is not a path', [...ANSWER.slice(0, 4), 'ControlGroup=gsm']],
    ['a line without a value', [...ANSWER.slice(1), 'ActiveState']],
  ])('does not take an answer with %s', async (_, lines) => {
    expect(await answering(lines).show(UNIT)).toBeUndefined();
  });

  it('starts, and kills the whole cgroup with SIGKILL', async () => {
    const systemctl = client('');
    expect(await systemctl.start(UNIT)).toBe('done');
    expect(called()).toEqual(['--no-ask-password', 'start', '--', UNIT]);
    expect(await systemctl.kill(UNIT)).toBe('done');
    expect(called()).toEqual(['--no-ask-password', 'kill', '--kill-whom=cgroup', '--signal=SIGKILL', '--', UNIT]);
  });

  it('tells a refusal from a call that did not finish', async () => {
    const refusing = client('process.exit(1);');
    expect(await refusing.start(UNIT)).toBe('failed');
    expect(await refusing.show(UNIT)).toBeUndefined();
    const hanging = client('setTimeout(() => {}, 30000);', 200);
    expect(await hanging.start(UNIT)).toBe('unknown');
    expect(await hanging.show(UNIT)).toBeUndefined();
    expect(await client("process.kill(process.pid, 'SIGTERM');").kill(UNIT)).toBe('unknown');
  });

  it('does not know how a call that answered too much ended', async () => {
    const flooding = client("process.stdout.write('x'.repeat(70000)); setTimeout(() => {}, 30000);");
    expect(await flooding.start(UNIT)).toBe('unknown');
    expect(await flooding.show(UNIT)).toBeUndefined();
  });

  it('fails when systemctl cannot be run', async () => {
    const missing = createSystemctlClient({ command: [join(dir, 'none')] });
    expect(await missing.start(UNIT)).toBe('failed');
    expect(await missing.show(UNIT)).toBeUndefined();
    const file = join(dir, 'unrunnable');
    writeFileSync(file, '');
    chmodSync(file, 0o600);
    expect(await createSystemctlClient({ command: [file] }).kill(UNIT)).toBe('failed');
  });

  it.each(['sshd.service', 'gsm-server@.service', 'gsm-server@Bad.service', 'gsm-server@a.service x', 'gsm-server@*.service', '--all'])('names no unit but a server\'s (%s)', async (name) => {
    const systemctl = client('');
    expect([await systemctl.start(name), await systemctl.kill(name), await systemctl.show(name)]).toEqual(['failed', 'failed', undefined]);
    expect(() => called()).toThrow();
  });
});

describe('the fake systemctl', () => {
  let fake: FakeSystemctl;
  afterEach(async () => {
    await fake.close();
  });
  const runs = (script: string): FakeSystemctl => createFakeSystemctl(() => ({ command: process.execPath, args: ['-e', script], env: {} }));
  const state = async (): Promise<string | undefined> => (await fake.show(UNIT))?.activeState;
  const waitFor = async (wanted: string): Promise<void> => {
    while ((await state()) !== wanted) await new Promise((done) => setTimeout(done, 20));
  };

  it('runs one process for an active unit, under a new invocation each start', async () => {
    fake = runs('setTimeout(() => {}, 30000)');
    expect(await state()).toBe('inactive');
    expect(await fake.start(UNIT)).toBe('done');
    const first = (await fake.show(UNIT))?.invocationId;
    expect(await fake.start(UNIT)).toBe('done');
    expect(fake.launches(UNIT)).toBe(1);
    expect(await fake.kill(UNIT)).toBe('done');
    await waitFor('failed');
    expect(await fake.show(UNIT)).toMatchObject({ result: 'signal' });
    await fake.start(UNIT);
    expect((await fake.show(UNIT))?.invocationId).not.toBe(first);
    expect(fake.launches(UNIT)).toBe(2);
  });

  it.each([
    [0, 'inactive', 'success'],
    [3, 'failed', 'exit-code'],
  ])('reports an exit with status %i as %s', async (code, activeState, result) => {
    fake = runs(`process.exit(${String(code)})`);
    await fake.start(UNIT);
    await waitFor(activeState);
    expect(await fake.show(UNIT)).toMatchObject({ result, controlGroup: '' });
    expect(await fake.kill(UNIT)).toBe('failed');
  });

  it('names no unit but a server\'s, as the real client does', async () => {
    fake = runs('setTimeout(() => {}, 30000)');
    const name = 'sshd.service';
    expect([await fake.start(name), await fake.kill(name), await fake.show(name)]).toEqual(['failed', 'failed', undefined]);
    expect(fake.launches(name)).toBe(0);
  });

  it('refuses to start over a process left in the unit', async () => {
    fake = runs("require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }).unref()");
    await fake.start(UNIT);
    await waitFor('inactive');
    expect(await fake.start(UNIT)).toBe('failed');
    expect(await fake.show(UNIT)).toMatchObject({ activeState: 'failed', result: 'resources' });
    expect(fake.launches(UNIT)).toBe(1);
  });
});
