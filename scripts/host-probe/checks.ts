// The host checks of ADR 0002 section 12, plus the directory check added from PR #191. Each starts
// its own dummy server and removes it again.
import { NotRun, type Check } from './report.ts';
import { g1, g2, g3 } from './control.ts';
import { g4, g7 } from './limits.ts';
import { g5, g8, directories } from './lifecycle.ts';

/**
 * Every check, in the order they run. G1 is first: G3 uses its rule to force a termination.
 * @param base - Where the server directories are.
 * @returns Them.
 */
export function hostChecks(base: string): Check[] {
  const revise = 'design revision with the owner before #24';
  return [
    { id: 'G1', title: 'polkit limits the supervisor to start, stop and kill of server units', fallback: 'a root-owned gsm-ctl wrapper through one sudoers rule', run: g1 },
    { id: 'G2', title: 'InvocationID differs per start and is readable without root', fallback: 'use the fallback runId of section 5', run: g2 },
    { id: 'G3', title: 'an expired stop timeout with SendSIGKILL=no leaves the processes alive', fallback: `try TimeoutStopSec=infinity, else ${revise}`, run: g3 },
    { id: 'G4', title: 'delegated sub-cgroup limits, under a slice ceiling the game cannot raise', fallback: `per-server only: keep the slice ceiling; slice ceiling: ${revise}`, run: g4 },
    { id: 'G5', title: 'a supervisor restart leaves servers running and it reconnects', fallback: revise, run: g5 },
    { id: 'G6', title: 'sibling hiding accepts %i', fallback: 'skip sibling hiding', run: () => Promise.reject(new NotRun('sibling hiding is not wanted (ADR 0002 section 13, choice 2)')) },
    { id: 'G7', title: "the supervisor's user can read what identity needs", fallback: 'see section 12: stat, status or cgroup membership unreadable is a stop point', run: g7 },
    { id: 'G8', title: 'ExecStop finishes before systemd signals; strategy none gets SIGTERM only', fallback: `KillMode=mixed, else ${revise}`, run: g8 },
    { id: 'FD', title: 'the game user can use /proc/self/fd directory handles under the unit sandbox', fallback: revise, run: (note) => directories(base, note) },
  ];
}
