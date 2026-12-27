// Every name the probe creates. All start with `gsmprobe`, so none can be a real manager's.

export const SUP_USER = 'gsmprobe-sup';
export const GAME_USER = 'gsmprobe-game';
export const ROOT_DIR = '/var/lib/gsmprobe';
export const LIB_DIR = `${ROOT_DIR}/lib`;
export const CFG_DIR = `${ROOT_DIR}/cfg`;
export const EVENT_DIR = `${ROOT_DIR}/events`;
export const RUN_DIR = '/run/gsmprobe';
/**
 * Where the data-directory check builds its tree. Fixed: root creates, changes and later deletes it,
 * so it must sit where only root can put or replace anything.
 */
export const BASE_DIR = '/srv/gsmprobe';
export const LOCK_FILE = '/run/gsmprobe.lock';
export const SOCKET_DIR = `${RUN_DIR}/console`;
export const UNIT_DIR = '/etc/systemd/system';
export const TEMPLATE = 'gsmprobe-server@.service';
/** No dash: `a-b.slice` would sit under a shared `a.slice`, and stopping that stops all of its children. */
export const SLICE = 'gsmprobegames.slice';
export const SUPERVISOR_UNIT = 'gsmprobe-supervisor.service';
export const OTHER_UNIT = 'gsmprobe-other.service';
export const RULE_FILE = '/etc/polkit-1/rules.d/00-gsmprobe.rules';
/** The group ceiling of the probe's slice: small, so reaching it cannot disturb the host. */
export const SLICE_MEMORY_MB = 256;
export const SLICE_TASKS = 96;

/** How one dummy server behaves. */
export interface ServerConfig {
  /** The adapter's stop strategy: a console command, or none at all. */
  readonly strategy?: 'command' | 'none';
  /** The game obeys neither the stop command nor `SIGTERM`. */
  readonly stubborn?: boolean;
  /** The holder puts the game in a sub-cgroup with its own limits (G4). */
  readonly subcgroup?: boolean;
  /** The three directories the holder opens as the real one does. */
  readonly directories?: Record<'install' | 'data' | 'working', { path: string; device: string; inode: string }>;
}

/**
 * The unit of one dummy server.
 * @param id - The server ID.
 * @returns The unit name.
 */
export function unitOf(id: string): string {
  return `gsmprobe-server@${id}.service`;
}

/**
 * The unit template, with the sandbox settings ADR 0002 section 4 gives the game units.
 * @param node - The Node executable.
 * @returns The file's text.
 */
export function templateText(node: string): string {
  return `[Unit]
Description=gsmprobe server %i (host probe, safe to remove)

[Service]
User=${GAME_USER}
Group=${GAME_USER}
ExecStart=${node} ${LIB_DIR}/unit.ts holder %i
ExecStop=${node} ${LIB_DIR}/unit.ts stop %i
KillMode=control-group
SendSIGKILL=no
TimeoutStopSec=30
Restart=no
UMask=0007
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes
Delegate=yes
Slice=${SLICE}
ReadWritePaths=${EVENT_DIR} ${SOCKET_DIR} ${BASE_DIR}
`;
}

/**
 * The dummy supervisor's unit.
 * @param node - The Node executable.
 * @returns The file's text.
 */
export function supervisorText(node: string): string {
  return `[Unit]
Description=gsmprobe supervisor (host probe, safe to remove)

[Service]
User=${SUP_USER}
Group=${SUP_USER}
ExecStart=${node} ${LIB_DIR}/unit.ts supervisor g5
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=${EVENT_DIR}
`;
}

export const SLICE_TEXT = `[Unit]
Description=gsmprobe games slice (host probe, safe to remove)

[Slice]
MemoryMax=${String(SLICE_MEMORY_MB)}M
MemorySwapMax=0
TasksMax=${String(SLICE_TASKS)}
`;

/** G1: the supervisor's user may start, stop and kill the server units, and nothing else. */
export const RULE_TEXT = `polkit.addRule(function (action, subject) {
  if (subject.user !== '${SUP_USER}' || action.id !== 'org.freedesktop.systemd1.manage-units') return polkit.Result.NOT_HANDLED;
  var server = /^gsmprobe-server@[a-z0-9][a-z0-9-]{0,39}\\.service$/.test(action.lookup('unit'));
  var verb = ['start', 'stop', 'kill'].indexOf(action.lookup('verb')) >= 0;
  return server && verb ? polkit.Result.YES : polkit.Result.NO;
});
`;
