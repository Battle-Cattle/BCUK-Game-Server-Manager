import { PROTOCOL_VERSION } from '@gsm/contract';
import { isHolderResponse } from '@gsm/contract/launch';
import { askHolder } from '../holder/client.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import type { SystemctlClient } from '../systemd/client.ts';
import { readBootId, readProcess } from './proc.ts';
import type { Attestation, IdentitySources } from './verify.ts';

/** How long a holder has to attest. */
const ATTEST_MS = 10_000;

/** What the facts about a run are read through. */
export interface SourceSettings {
  readonly systemctl: SystemctlClient;
  /** Where the holders' sockets are. */
  readonly consoleDir: string;
}

/**
 * Asks a server's holder to attest. A holder of another protocol major is not believed, and an answer
 * without `game` attests nothing: its `childPid` is for waiting only, never permission to signal.
 * @param path - The holder's socket.
 * @returns The attestation, or undefined.
 */
async function attestationFrom(path: string): Promise<Attestation | undefined> {
  const answer = await askHolder(path, 'attest', {}, ATTEST_MS);
  if (answer.kind !== 'ok' || !isHolderResponse('attest', answer.body)) return undefined;
  const { protocol, holder, game } = answer.body;
  return protocol.major === PROTOCOL_VERSION.major && game !== undefined ? { holder, game } : undefined;
}

/**
 * The sources `verifyRun` checks a run against: `systemctl show`, `/proc` and the holder's attestation.
 * @param settings - What they are read through.
 * @returns The sources.
 */
export function createIdentitySources(settings: SourceSettings): IdentitySources {
  const { systemctl, consoleDir } = settings;
  return {
    unit: async (name) => {
      const shown = await systemctl.show(name);
      if (shown === undefined) return undefined;
      const { activeState, invocationId, controlGroup } = shown;
      return { activeState, runId: invocationId, controlGroup };
    },
    process: (pid) => readProcess(pid),
    attest: async (serverId) => attestationFrom(holderSocketPath(consoleDir, serverId)),
    bootId: () => readBootId(),
  };
}
