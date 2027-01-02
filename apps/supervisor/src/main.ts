import { ConfigError, createLogger, EXIT_CONFIG } from '@gsm/contract/runtime';
import { loadPolicy, type Policy } from '@gsm/contract/launch';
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
import { listRegistrations, stateHandlers, type StateDeps, isRegistered } from './lifecycle/handlers.ts';
import { reconcileAll } from './lifecycle/reconcile.ts';
import { startHandlers } from './lifecycle/start.ts';
import { stopHandlers } from './lifecycle/stop.ts';
import { createToolRegistry } from './jobs/registry.ts';
import { createChangeLedger } from './registration/changes.ts';
import { registrationHandlers } from './registration/handlers.ts';
import { createKeyedLock } from './registration/lock.ts';
import { createDefinitionStore } from './store/definitions.ts';
import { createOwedStore } from './store/owed.ts';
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
 * The handlers that report on servers: their states, the changes of them and their consoles.
 * @param deps - What reporting works with, where the holders' sockets are, and how the changes are numbered.
 * @returns The handlers.
 */
function reportingHandlers(deps: StateDeps & { readonly consoleDir: string; readonly numbers: EventNumbers; readonly caps: Policy['caps'] }): Parameters<typeof startIpcServer>[0]['handlers'] {
  return {
    ...stateHandlers(deps),
    ...eventHandlers({
      states: () => listRegistrations(deps),
      registered: (serverId) => isRegistered(deps.store, serverId),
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
    const owed = createOwedStore(config.stateDir);
    const audit = createAuditSink(auditDir, log, owed);
    const store = createDefinitionStore(config.stateDir, policy);
    const secrets = createSecretStore(config.stateDir);
    const serverLock = createKeyedLock();
    const changes = createChangeLedger({ audit, owed, store, secrets, log });
    const tools = createToolRegistry(policy.tools);
    const systemctl = createSystemctlClient({ timeoutMs: SYSTEMCTL_MS });
    const lifecycle = { store, systemctl, gameStateDir: config.gameStateDir, policy, installRoot: config.installDir, audit, log, serverLock, sources: createIdentitySources({ systemctl, consoleDir: config.consoleDir }), watching: new Set<string>(), signal };
    const numbers = await eventNumbers(config.stateDir, log);
    // A directory that cannot be listed leaves the records unsettled, and the socket up to report it.
    const serverIds = await store.list().then(
      // One that cannot be read just now is looked at again until it can.
      ({ records, unreadable }) => [...records.map((record) => record.serverId), ...unreadable],
      (error: unknown) => {
        log.error({ err: error }, 'the records of the servers cannot be listed, so none is settled');
        return [];
      },
    );
    const ipc = await startIpcServer({
      socketPath: config.socketPath,
      socketGroup: config.socketGroup,
      stateDir: config.stateDir,
      auditDir,
      audit,
      serverCount: () => store.count(),
      handlers: {
        ...registrationHandlers({ store, secrets, policy, installRoot: config.installDir, tools, audit, changes, log, serverLock }),
        ...holdHandlers({ store, maxMs: policy.caps.holdMs, audit, log, serverLock }),
        ...jobHandlers({ store, tools, audit, log, serverLock }),
        ...reportingHandlers({ store, systemctl, gameStateDir: config.gameStateDir, consoleDir: config.consoleDir, log, serverLock, numbers, caps: policy.caps }),
        ...startHandlers(lifecycle),
        ...stopHandlers({ ...lifecycle, consoleDir: config.consoleDir }),
        ...forceKillHandlers({ ...lifecycle, consoleDir: config.consoleDir }),
      },
      secret: config.ipcSecret,
      log,
    });
    // Once the socket is ours, so that a second supervisor writes nothing. Each takes its servers' locks
    // before anything else can run, so a request for a server waits its turn.
    await Promise.all([changes.recoverAll(serverLock), reconcileAll({ ...lifecycle, consoleDir: config.consoleDir }, serverIds)]);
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
