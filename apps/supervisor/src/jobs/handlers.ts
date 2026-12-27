import type { Actor, JobDefinition, OperationName } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { isIdle } from '../lifecycle/idle.ts';
import { stored } from '../ipc/stored.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { ToolRegistry } from './registry.ts';

/** What the job operations work with. */
export interface JobDeps {
  readonly store: DefinitionStore;
  readonly tools: ToolRegistry;
  readonly audit: AuditSink;
  readonly log: Logger;
  /** The per-server lock that registration also takes. */
  readonly serverLock: KeyedLock;
}

/** A `runJob` request that passed its schema. */
interface RunRequest {
  readonly serverId: string;
  readonly actor: Actor;
  readonly job: string;
  readonly options?: readonly string[];
}

/**
 * The registered job a request names, if it offers every option asked for. Nothing else in the request
 * can add to what runs.
 * @param deps - What the operation works with.
 * @param request - The request.
 * @returns The job.
 * @throws {RefusedError} `unknown-server`, `conflict` for a server that is starting or running or whose record
 * cannot be used, or `refused` for a definition a start would not take, an unknown job or an unknown option.
 */
async function registeredJob(deps: JobDeps, request: RunRequest): Promise<JobDefinition> {
  const { serverId } = request;
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  // A job writes to the server's directories, which a running game uses.
  if (!isIdle(record)) throw new RefusedError('conflict');
  // The definition as a start would take it: both files agree and the current policy still allows it.
  const loaded = await deps.store.loadForStart(serverId);
  if (!loaded.ok) throw new RefusedError('refused');
  const job = loaded.registration.jobs?.find((candidate) => candidate.name === request.job);
  const offered = new Set(job?.options.map((option) => option.name));
  if (job === undefined || !(request.options ?? []).every((option) => offered.has(option))) throw new RefusedError('refused');
  return job;
}

/**
 * `runJob`: checks the request and the tool, records that the job was asked for, and answers
 * `not-implemented`, because nothing runs a job yet (#155).
 * @param deps - What the operation works with.
 * @param request - The request.
 * @returns Never.
 * @throws {RefusedError} As {@link registeredJob}, `refused` for a tool that fails its check, and
 * otherwise `not-implemented`.
 */
async function runJob(deps: JobDeps, request: RunRequest): Promise<never> {
  const { serverId, actor } = request;
  return deps.serverLock(serverId, async () => {
    const job = await registeredJob(deps, request);
    const tool = await deps.tools.verify(job.toolId);
    if (!tool.ok) {
      deps.log.error({ serverId, toolId: job.toolId, problem: tool.problem }, 'a registered tool cannot be used');
      throw new RefusedError('refused');
    }
    deps.audit.jobRequested({ serverId, userId: actor.userId, role: actor.role, requestId: actor.requestId, job: job.name, toolId: job.toolId });
    throw new RefusedError('not-implemented');
  });
}

/**
 * The handler for running a registered job (ADR 0005 section 7).
 * @param deps - Store, tool registry, audit sink, logger and the per-server lock.
 * @returns The handler, for the local interface.
 */
export function jobHandlers(deps: JobDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked the request against the operation's schema before a handler sees it.
  return { runJob: (request) => runJob(deps, request as unknown as RunRequest) };
}
