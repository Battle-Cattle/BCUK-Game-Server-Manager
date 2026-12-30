import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LaunchDefinition } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { LaunchRefused } from './refused.ts';

type Limits = LaunchDefinition['limits'];

/** Where the cgroup files are; only tests change them. */
export interface CgroupRoots {
  readonly mount: string;
  /** The file that names this process's cgroup. */
  readonly self: string;
}

const ROOTS: CgroupRoots = { mount: '/sys/fs/cgroup', self: '/proc/self/cgroup' };

/** The game's own cgroup, with its limits set. */
export interface GameCgroup {
  /**
   * Moves a process into it. A failure is logged, never thrown: the game is already running and is not
   * killed for this.
   */
  join(pid: number): void;
}

/**
 * The interface file, controller and value of each limit that was asked for.
 * @param limits - The definition's limits.
 * @returns One entry per limit asked for.
 */
function settings(limits: Limits): { controller: string; file: string; value: string }[] {
  const { memoryMb, tasks, cpuWeight } = limits;
  return [
    ...(memoryMb === undefined ? [] : [{ controller: 'memory', file: 'memory.max', value: String(memoryMb * 1024 * 1024) }]),
    ...(tasks === undefined ? [] : [{ controller: 'pids', file: 'pids.max', value: String(tasks) }]),
    ...(cpuWeight === undefined ? [] : [{ controller: 'cpu', file: 'cpu.weight', value: String(cpuWeight) }]),
  ];
}

/**
 * Makes a sub-cgroup that the supervisor can list. The unit's `UMask=0007` would leave it closed to
 * other users, and the supervisor's membership check reads `cgroup.procs` in it (check G7).
 * @param parent - The cgroup to make it in.
 * @param name - Its name.
 * @returns Its path.
 */
function subCgroup(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  chmodSync(path, 0o755);
  return path;
}

/**
 * The delegated cgroup of this holder's unit. Anything else is left alone: the holder may only rearrange
 * what systemd handed to its own unit.
 * @param serverId - The server, which names the unit.
 * @param roots - Where the cgroup files are.
 * @returns The cgroup's path.
 * @throws {Error} When this process is not in the unit's own cgroup.
 */
function unitCgroup(serverId: string, roots: CgroupRoots): string {
  const own = /^0::(.*)$/m.exec(readFileSync(roots.self, 'utf8'))?.[1];
  if (own === undefined || basename(own) !== `gsm-server@${serverId}.service`) {
    throw new Error(`not in the unit's cgroup: ${own ?? 'no unified hierarchy'}`);
  }
  return join(roots.mount, own);
}

/**
 * Applies a definition's limits in a sub-cgroup of the unit's (ADR 0002 section 4, layer 2): the holder
 * first moves into a sub-cgroup of its own, as a cgroup with processes cannot hand controllers down,
 * then enables them and makes the game's. These limits guard against accidents only, as the game runs as
 * the holder's user; the slice's ceiling is what holds.
 * @param serverId - The server, which names the unit.
 * @param limits - The definition's limits, already within the policy's caps.
 * @param log - The holder's logger.
 * @param roots - Where the cgroup files are.
 * @returns The game's cgroup, or undefined when no limit is asked for.
 * @throws {LaunchRefused} When a limit cannot be applied, so the game does not run without it.
 */
export function prepareGameCgroup(serverId: string, limits: Limits, log: Logger, roots: CgroupRoots = ROOTS): GameCgroup | undefined {
  const wanted = settings(limits);
  if (wanted.length === 0) return undefined;
  let game: string;
  try {
    const unit = unitCgroup(serverId, roots);
    writeFileSync(join(subCgroup(unit, 'holder'), 'cgroup.procs'), String(process.pid));
    writeFileSync(join(unit, 'cgroup.subtree_control'), wanted.map(({ controller }) => `+${controller}`).join(' '));
    game = subCgroup(unit, 'game');
    for (const { file, value } of wanted) writeFileSync(join(game, file), value);
  } catch (error) {
    log.error({ err: error, serverId }, 'the resource limits cannot be applied');
    throw new LaunchRefused('the resource limits cannot be applied');
  }
  return {
    join: (pid) => {
      try {
        writeFileSync(join(game, 'cgroup.procs'), String(pid));
      } catch (error) {
        log.error({ err: error, serverId, pid }, 'the game is running without its own resource limits');
      }
    },
  };
}
