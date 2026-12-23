import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Policy } from '@gsm/contract/launch';

/** The largest tool that is hashed. */
const MAX_TOOL_BYTES = 512 * 1024 * 1024;
/** The largest record beside a tool. */
const MAX_RECORD_BYTES = 1024;
const CHUNK_BYTES = 1024 * 1024;
/** A tool name is also a file name, so it is checked here whatever the caller did. */
const TOOL_ID = /^[a-z][a-z0-9_-]{0,31}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;

/** Why a tool cannot be used. */
type ToolProblem = 'no-registry' | 'unknown' | 'untrusted' | 'unreadable' | 'digest';
type ToolCheck = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly problem: ToolProblem };

/** The manager's tool registry, read and never written (ADR 0005 section 7). */
export interface ToolRegistry {
  /**
   * Checks that a tool is registered, that only the registry's owner can change it and that its bytes
   * still have the pinned digest. Execution calls this immediately before every run.
   * @param toolId - The tool.
   * @returns The file to run, or why not.
   */
  verify(toolId: string): Promise<ToolCheck>;
}

/** A tool that cannot be used, thrown between the steps of a check. */
class Unusable extends Error {
  readonly problem: ToolProblem;

  /**
   * @param problem - Why the tool cannot be used.
   */
  constructor(problem: ToolProblem) {
    super(problem);
    this.problem = problem;
  }
}

/**
 * Whether only the registry's owner can change a file or directory.
 * @param stats - Its status.
 * @param ownerUid - The user that must own it.
 * @returns True when the owner matches and neither its group nor others can write it.
 */
function ownedOnly(stats: Stats, ownerUid: number): boolean {
  return stats.uid === ownerUid && (stats.mode & 0o022) === 0;
}

/**
 * Why a registry file could not be opened, so the log tells the operator what to look at.
 * @param error - The failed open.
 * @returns `unknown` for a missing file, `untrusted` for a link, otherwise `unreadable`.
 */
function openProblem(error: unknown): ToolProblem {
  const { code } = error as NodeJS.ErrnoException;
  if (code === 'ENOENT') return 'unknown';
  return code === 'ELOOP' ? 'untrusted' : 'unreadable';
}

/**
 * Opens a registry file, not following a link and not blocking on a FIFO, checks it through that one
 * handle and hands it to the reader.
 * @param path - The file.
 * @param ownerUid - The user that must own it.
 * @param maxBytes - The largest size accepted.
 * @param read - Reads the checked file.
 * @returns What the reader returns.
 * @throws {Unusable} As {@link openProblem}, or `untrusted` for a file that fails a check.
 */
async function withFile<T>(path: string, ownerUid: number, maxBytes: number, read: (file: FileHandle) => Promise<T>): Promise<T> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new Unusable(openProblem(error));
  }
  try {
    const stats = await file.stat();
    if (!stats.isFile() || !ownedOnly(stats, ownerUid) || stats.size > maxBytes) throw new Unusable('untrusted');
    return await read(file);
  } finally {
    await file.close();
  }
}

/**
 * The digest a tool's record pins.
 * @param file - The open record.
 * @returns The SHA-256 digest, in hex.
 * @throws {Unusable} `untrusted` for a record that is not `{"sha256": "<64 hex>"}`.
 */
async function pinnedDigest(file: FileHandle): Promise<string> {
  let record: unknown;
  try {
    record = JSON.parse(await file.readFile('utf8'));
  } catch {
    throw new Unusable('untrusted');
  }
  const digest = typeof record === 'object' && record !== null ? (record as Record<string, unknown>)['sha256'] : undefined;
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new Unusable('untrusted');
  return digest;
}

/**
 * The digest of a file's bytes, read in pieces up to the size limit.
 * @param file - The open file.
 * @returns The SHA-256 digest, in hex.
 * @throws {Unusable} `untrusted` when it grew past the limit.
 */
async function digestOf(file: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let total = 0;
  let { bytesRead } = await file.read(chunk, 0, chunk.length, null);
  while (bytesRead > 0) {
    total += bytesRead;
    if (total > MAX_TOOL_BYTES) throw new Unusable('untrusted');
    hash.update(chunk.subarray(0, bytesRead));
    ({ bytesRead } = await file.read(chunk, 0, chunk.length, null));
  }
  return hash.digest('hex');
}

/**
 * The checks of one tool in an existing registry.
 * @param tools - Where the registry is and who owns it.
 * @param toolId - The tool.
 * @returns The tool's path.
 * @throws {Unusable} For the first check that fails.
 */
async function checked(tools: NonNullable<Policy['tools']>, toolId: string): Promise<string> {
  const { directory, ownerUid } = tools;
  const stats = await lstat(directory).catch((error: unknown) => {
    throw new Unusable(openProblem(error) === 'unknown' ? 'no-registry' : 'unreadable');
  });
  if (!stats.isDirectory() || !ownedOnly(stats, ownerUid)) throw new Unusable('untrusted');
  if (!TOOL_ID.test(toolId)) throw new Unusable('unknown');
  const path = join(directory, toolId);
  const pinned = await withFile(`${path}.json`, ownerUid, MAX_RECORD_BYTES, pinnedDigest);
  if ((await withFile(path, ownerUid, MAX_TOOL_BYTES, digestOf)) !== pinned) throw new Unusable('digest');
  return path;
}

/**
 * The registry the policy file names: `<directory>/<toolId>` is the tool and `<toolId>.json` beside it
 * pins its digest.
 * @param tools - Where the registry is and who owns it; without it no tool is registered.
 * @returns The registry.
 */
export function createToolRegistry(tools: Policy['tools']): ToolRegistry {
  return {
    verify: async (toolId) => {
      if (tools === undefined) return { ok: false, problem: 'no-registry' };
      try {
        return { ok: true, path: await checked(tools, toolId) };
      } catch (error) {
        return { ok: false, problem: error instanceof Unusable ? error.problem : 'unreadable' };
      }
    },
  };
}
