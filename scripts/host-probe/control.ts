// G1 to G3: what the supervisor may do to a unit, how its runs differ and what a timed-out stop leaves.
import { existsSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { OTHER_UNIT, RULE_FILE, RULE_TEXT, SOCKET_DIR, SUP_USER, unitOf } from './names.ts';
import { need, NotRun, type Note } from './report.ts';
import { alive, createLog, destroy, eventOf, events, must, run, show, sleep, start, unlessHalted, waitFor } from './system.ts';
import { using, control, KILL, timedOutStop } from './common.ts';

/**
 * G1, the calls that must work.
 * @param note - The evidence.
 */
async function allowed(note: Note): Promise<void> {
  const unit = unitOf('g1');
  writeFileSync('/var/lib/gsmprobe/cfg/g1.json', '{}');
  await createLog('g1');
  // polkit picks a new rule up by itself, a moment later.
  await waitFor('the rule to let the start through', async () => (await control('start', unit)).code === 0, 15);
  await eventOf('g1', 'holder-ready');
  for (const args of [['stop', unit], ['start', unit], [...KILL, unit]]) {
    const ran = await control(...args);
    need(ran.code === 0, `${args[0] ?? ''} of ${unit} was refused: ${ran.err}`);
  }
  note('start, stop and kill of a server unit are allowed');
}

/**
 * G1, the calls that must not work.
 * @param note - The evidence.
 */
async function denied(note: Note): Promise<void> {
  await must('systemctl', 'start', OTHER_UNIT);
  const unit = unitOf('g1');
  const attempts = [
    ['stop', OTHER_UNIT],
    [...KILL, OTHER_UNIT],
    ['restart', OTHER_UNIT],
    ['start', 'gsmprobe-server@Not_An_Id.service'],
    ['restart', unit],
    ['set-property', '--runtime', unit, 'MemoryMax=1G'],
    ['daemon-reload'],
  ];
  const through: string[] = [];
  for (const args of attempts) if ((await control(...args)).code === 0) through.push(args.join(' '));
  await run('systemctl', ['stop', OTHER_UNIT]);
  need(through.length === 0, `allowed but must not be: ${through.join('; ')}`);
  note(`refused: ${attempts.map((args) => args.join(' ')).join('; ')}`);
}

/**
 * G1.
 * @param note - The evidence.
 */
export async function g1(note: Note): Promise<void> {
  if (!existsSync('/etc/polkit-1/rules.d')) throw new NotRun('polkit has no rules.d directory here: is polkitd installed?');
  writeFileSync(RULE_FILE, RULE_TEXT, { mode: 0o644 });
  await using(['g1'], async () => {
    await allowed(note);
    await denied(note);
  });
}

/**
 * G2.
 * @param note - The evidence.
 */
export async function g2(note: Note): Promise<void> {
  await using(['g2'], async () => {
    const runs: Record<string, string>[] = [];
    for (let n = 0; n < 2; n += 1) {
      await start('g2');
      runs.push(await show(unitOf('g2'), 'InvocationID', 'ExecMainStartTimestampMonotonic'));
      await must('systemctl', 'stop', unitOf('g2'));
    }
    const [first, second] = runs;
    note(`runs: ${JSON.stringify(runs)}`);
    need(first?.['InvocationID'] !== '' && first?.['InvocationID'] !== second?.['InvocationID'], 'InvocationID does not differ between starts');
  });
}

/**
 * Whether a holder still answers on its socket.
 * @param id - The server ID.
 * @returns True when an attestation comes back.
 */
function attests(id: string): Promise<boolean> {
  const answered = new Promise<boolean>((resolve) => {
    const socket = connect(`${SOCKET_DIR}/${id}.sock`, () => socket.write('attest\n'));
    const done = (answer: boolean): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(5000, () => {
      done(false);
    });
    socket.once('data', () => {
      done(true);
    });
    socket.once('error', () => {
      done(false);
    });
  });
  return unlessHalted(answered);
}

/**
 * G3: what an expired stop timeout leaves, and that forced termination still works on it.
 * @param note - The evidence.
 */
async function g3Timeout(note: Note): Promise<void> {
  const { game, state } = await timedOutStop('g3', { stubborn: true });
  note(`after the stop timed out: ${JSON.stringify(state)}`);
  need(alive(game), 'the game was killed: something sent SIGKILL');
  need(await attests('g3'), 'the holder no longer answers');
  need(!['inactive', 'activating'].includes(state['ActiveState'] ?? ''), 'the unit does not show the run as unfinished');
  const forced = await control(...KILL, unitOf('g3'));
  need(forced.code === 0, `forced termination as ${SUP_USER} failed: ${forced.err} (needs G1)`);
  await waitFor('the game to be killed', () => !alive(game), 10);
  note('the processes stayed alive, the holder attested and the forced termination ended them');
}

/**
 * G3: what a start does while the previous run's processes are still there.
 * @param note - The evidence.
 */
async function g3Restart(note: Note): Promise<void> {
  await destroy('g3');
  const { game } = await timedOutStop('g3', { stubborn: true });
  const again = await run('systemctl', ['start', unitOf('g3')]);
  await sleep(3000);
  const state = await show(unitOf('g3'), 'ActiveState', 'SubState', 'Result');
  const started = events('g3').filter((entry) => entry.event === 'game-start').length;
  const journal = await run('journalctl', ['-u', unitOf('g3'), '-n', '40', '-o', 'cat', '--no-pager']);
  const refusal = journal.out.split('\n').findLast((line) => line.includes('Will not start'));
  if (refusal !== undefined) note(`systemd: ${refusal}`);
  note(`start over left-over processes: exit ${String(again.code)}, ${JSON.stringify(state)}, old game alive: ${String(alive(game))}, games started: ${String(started)}`);
  need(alive(game), 'the second start killed the old game');
  need(started === 1, 'a second game was started beside the first');
}

/**
 * G3.
 * @param note - The evidence.
 */
export async function g3(note: Note): Promise<void> {
  await using(['g3'], async () => {
    await g3Timeout(note);
    await g3Restart(note);
  });
  note('the machine-shutdown part is checked by `prepare-reboot` and `after-reboot`');
}
