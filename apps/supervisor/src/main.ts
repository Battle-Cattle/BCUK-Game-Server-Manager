import { ConfigError, createLogger, EXIT_CONFIG } from '@gsm/contract/runtime';
import { loadPolicy } from '@gsm/contract/launch';
import { join } from 'node:path';
import { loadSupervisorConfig } from './config.ts';
import { consoleHandlers } from './console/stream.ts';
import { createIdentitySources } from './identity/sources.ts';
import { createAuditSink } from './ipc/audit.ts';
import { startIpcServer } from './ipc/server.ts';
import { SocketError } from './ipc/socket.ts';
import { holdHandlers } from './inactivity/hold.ts';
import { jobHandlers } from './jobs/handlers.ts';
import { eventNumbers, type EventNumbers } from './lifecycle/epoch.ts';
import { forceKillHandlers } from './lifecycle/force-kill.ts';
import { eventHandlers } from './lifecycle/events.ts';
import { listStates, stateHandlers, type StateDeps } from './lifecycle/handlers.ts';
import { startHandlers } from './lifecycle/start.ts';
import { stopHandlers } from './lifecycle/stop.ts';
import { createToolRegistry } from './jobs/registry.ts';
import { registrationHandlers } from './registration/handlers.ts';
import { createKeyedLock } from './registration/lock.ts';
import { createDefinitionStore, StoreError, type DefinitionStore } from './store/definitions.ts';
import { createSecretStore } from './store/secrets.ts';
import { createSystemctlClient } from './systemd/client.ts';

/** How long one call of `systemctl` may take: less than the API waits for the answer it is part of. */
const SYSTEMCTL_MS = 5000;

/** The exit code when the local interface cannot start (`EX_UNAVAILABLE`). */
const EXIT_UNAVAILABLE = 69;

/**
 * Resolves when a signal aborts.
 * @param signal - The stop signal.
 * @returns A promise that settles on abort.
 */
function stopped(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => { resolve(); }, { once: true });
  });
}

/**
 * Whether an ID is registered. A record that cannot be read is one: its state is reported as `unknown`.
 * @param store - The definitions.
 * @param serverId - The server.
 * @returns False when there is no record.
 */
async function isRegistered(store: DefinitionStore, serverId: string): Promise<boolean> {
  try {
    return (await store.read(serverId)) !== undefined;
  } catch (error) {
    if (error instanceof StoreError) return true;
    throw error;
  }
}

/**
 * The handlers that report on servers: their states, the changes of them and their consoles.
 * @param deps - What reporting works with, where the holders' sockets are, and how the changes are numbered.
 * @returns The handlers.
 */
function reportingHandlers(deps: StateDeps & { readonly consoleDir: string; readonly numbers: EventNumbers }): Parameters<typeof startIpcServer>[0]['handlers'] {
  return {
    ...stateHandlers(deps),
    ...eventHandlers({
      states: async () => (await listStates(deps)).servers,
      registered: (serverId) => isRegistered(deps.store, serverId),
      registrations: async () => new Map((await deps.store.list()).records.map((record) => [record.serverId, record.registrationId])),
      log: deps.log,
      numbers: deps.numbers,
    }),
    ...consoleHandlers(deps),
  };
}

/**
 * Runs the supervisor: validates its configuration, serves the local interface on its Unix socket
 * until the stop signal, then closes. The supervisor runs on its own, with no dependency on the API
 * or the web app (ADR 0002). Process control, identity and lifecycle arrive in later parts.
 * @param env - The process environment.
 * @param signal - Aborted on SIGTERM or SIGINT.
 * @param policyOwner - The user that must own the policy file; only tests change it from root.
 * @returns The process exit code.
 */
export async function run(env: NodeJS.ProcessEnv, signal: AbortSignal, policyOwner = 0): Promise<number> {
  const bootLog = createLogger('gsm-supervisor', 'info');
  try {
    const config = loadSupervisorConfig(env);
    const log = createLogger('gsm-supervisor', config.logLevel);
    const policy = loadPolicy(config.policyPath, policyOwner);
    const auditDir = join(config.stateDir, 'audit');
    const audit = createAuditSink(auditDir, log);
    const store = createDefinitionStore(config.stateDir, policy);
    const secrets = createSecretStore(config.stateDir);
    const serverLock = createKeyedLock();
    const tools = createToolRegistry(policy.tools);
    const systemctl = createSystemctlClient({ timeoutMs: SYSTEMCTL_MS });
    const lifecycle = { store, systemctl, gameStateDir: config.gameStateDir, policy, installRoot: config.installDir, audit, log, serverLock, sources: createIdentitySources({ systemctl, consoleDir: config.consoleDir }), signal };
    const numbers = await eventNumbers(config.stateDir, log);
    const ipc = await startIpcServer({
      socketPath: config.socketPath,
      socketGroup: config.socketGroup,
      stateDir: config.stateDir,
      auditDir,
      audit,
      serverCount: () => store.count(),
      handlers: {
        ...registrationHandlers({ store, secrets, policy, installRoot: config.installDir, tools, audit, log, serverLock }),
        ...holdHandlers({ store, maxMs: policy.caps.holdMs, audit, log, serverLock }),
        ...jobHandlers({ store, tools, audit, log, serverLock }),
        ...reportingHandlers({ store, systemctl, gameStateDir: config.gameStateDir, consoleDir: config.consoleDir, log, serverLock, numbers }),
        ...startHandlers(lifecycle),
        ...stopHandlers({ ...lifecycle, consoleDir: config.consoleDir }),
        ...forceKillHandlers({ ...lifecycle, consoleDir: config.consoleDir }),
      },
      secret: config.ipcSecret,
      log,
    });
    log.info({ stateDir: config.stateDir, socketPath: config.socketPath }, 'listening on the local socket');
    await stopped(signal);
    await ipc.close();
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      bootLog.fatal({ problems: error.problems }, 'invalid configuration');
      return EXIT_CONFIG;
    }
    if (error instanceof SocketError) {
      bootLog.fatal({ reason: error.message }, 'the local socket cannot be started');
      return EXIT_UNAVAILABLE;
    }
    throw error;
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    process.once(name, () => { stop.abort(); });
  }
  process.exitCode = await run(process.env, stop.signal);
}
