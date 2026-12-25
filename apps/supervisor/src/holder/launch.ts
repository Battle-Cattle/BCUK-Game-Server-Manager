import { join } from 'node:path';
import {
  definitionHash,
  parseLaunchRecord,
  parseStartRequest,
  spawnSpec,
  type ParsedRecord,
  type Policy,
  type SpawnSpec,
  type StartRequest,
} from '@gsm/contract/launch';
import { readStoredFile } from '../store/files.ts';

/** A start the holder will not run. The message is fixed text and never quotes a file. */
export class LaunchRefused extends Error {
  /**
   * @param message - Why.
   */
  constructor(message: string) {
    super(message);
    this.name = 'LaunchRefused';
  }
}

/** A start that passed every check. */
export interface CheckedLaunch {
  readonly start: StartRequest;
  /** How to run the game, with `cwd` as the absolute working directory. */
  readonly spec: SpawnSpec;
  readonly cwd: string;
}

/**
 * Reads one of the two files the supervisor hands the holder.
 * @param parse - The parser for its kind.
 * @param path - The file.
 * @param serverId - The server it must be for.
 * @param name - What the file is, for the refusal.
 * @returns The record.
 * @throws {LaunchRefused} When the file is missing or cannot be used.
 */
async function readHandedOver<T>(parse: (serverId: string, text: string) => ParsedRecord<T>, path: string, serverId: string, name: string): Promise<T> {
  const file = await readStoredFile(path);
  if (file.kind === 'absent') throw new LaunchRefused(`there is no ${name}`);
  const parsed = file.kind === 'text' ? parse(serverId, file.text) : { kind: 'corrupt' as const };
  if (parsed.kind !== 'ok') throw new LaunchRefused(`the ${name} is ${parsed.kind}`);
  return parsed.record;
}

/**
 * Reads the start request and the launch record, and checks that the definition is the one the
 * supervisor expects and that the current policy still allows it (ADR 0002 D5). Nothing is changed.
 * The directories are not yet opened and compared with the request's: that is #173.
 * @param stateDir - The supervisor's state directory.
 * @param serverId - A valid server ID.
 * @param policy - The policy from the root-owned file.
 * @returns What to run.
 * @throws {LaunchRefused} When anything does not hold.
 * @throws {Error} When a file cannot be read for another reason.
 */
export async function checkLaunch(stateDir: string, serverId: string, policy: Policy): Promise<CheckedLaunch> {
  const file = `${serverId}.json`;
  const start = await readHandedOver(parseStartRequest, join(stateDir, 'start', file), serverId, 'start request');
  const launch = await readHandedOver(parseLaunchRecord, join(stateDir, 'launch', file), serverId, 'launch record');
  const { registration } = launch;
  const computed = definitionHash(registration);
  if (computed !== start.definitionHash || computed !== launch.definitionHash) throw new LaunchRefused('the definition is not the one the start asks for');
  const result = spawnSpec(registration, policy);
  if (!result.ok) throw new LaunchRefused(result.reason);
  // The copy action comes with #49; running without it would start on the old files, asked for or not.
  if (start.applyUpdate) throw new LaunchRefused('applying an update is not supported');
  if (registration.definition.preStart.kind !== 'none') throw new LaunchRefused('the pre-start action is not supported');
  return { start, spec: result.spec, cwd: join(registration.directories.install, result.spec.workingDirectory) };
}
