import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

/** The kernel's state number of a TCP socket that listens, and of a UDP socket that is bound and unconnected. */
const LISTENING = { tcp: '0A', udp: '07' } as const;

/**
 * The sockets of the network namespace that listen on a port.
 * @param protocol - TCP or UDP, over either IP version.
 * @param port - The port.
 * @param procRoot - Where `/proc` is.
 * @returns Their inodes.
 */
function listeners(protocol: keyof typeof LISTENING, port: number, procRoot: string): Set<string> {
  const inodes = new Set<string>();
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const table of [protocol, `${protocol}6`]) {
    let text = '';
    try {
      text = readFileSync(`${procRoot}/net/${table}`, 'utf8');
    } catch {
      // A kernel without IPv6 has no table for it.
    }
    for (const line of text.split('\n')) {
      const fields = line.trim().split(/\s+/u);
      const [, local, , state] = fields;
      if (state === LISTENING[protocol] && local?.endsWith(`:${hex}`) === true) inodes.add(fields[9] ?? '');
    }
  }
  return inodes;
}

/**
 * The parent of a process.
 * @param pid - The process.
 * @param procRoot - Where `/proc` is.
 * @returns Its parent's PID, or undefined when it has gone.
 */
function parentOf(pid: string, procRoot: string): string | undefined {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
  } catch {
    return undefined;
  }
}

/**
 * A process and everything it started that still has it as an ancestor.
 * @param root - The process.
 * @param procRoot - Where `/proc` is.
 * @returns Their PIDs.
 */
function family(root: number, procRoot: string): string[] {
  const parents = new Map(readdirSync(procRoot).filter((name) => /^\d+$/u.test(name)).map((pid) => [pid, parentOf(pid, procRoot)]));
  const found = [String(root)];
  for (const pid of found) {
    for (const [child, parent] of parents) if (parent === pid) found.push(child);
  }
  return found;
}

/**
 * Whether a process has one of the sockets open.
 * @param pid - The process.
 * @param inodes - The sockets.
 * @param procRoot - Where `/proc` is.
 * @returns False also for a process that cannot be read.
 */
function holds(pid: string, inodes: ReadonlySet<string>, procRoot: string): boolean {
  try {
    return readdirSync(`${procRoot}/${pid}/fd`).some((fd) => {
      try {
        const inode = /^socket:\[(\d+)\]$/u.exec(readlinkSync(`${procRoot}/${pid}/fd/${fd}`))?.[1];
        return inode !== undefined && inodes.has(inode);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Whether the game, or a process it started, listens on a port. A listener of anything else, such as another
 * server that already holds the port, does not count.
 * @param pid - The game.
 * @param protocol - TCP or UDP.
 * @param port - The port.
 * @param procRoot - Where `/proc` is; only tests change it.
 * @returns True when it does.
 */
export function listensOn(pid: number, protocol: keyof typeof LISTENING, port: number, procRoot = '/proc'): boolean {
  const inodes = listeners(protocol, port, procRoot);
  return inodes.size > 0 && family(pid, procRoot).some((each) => holds(each, inodes, procRoot));
}
