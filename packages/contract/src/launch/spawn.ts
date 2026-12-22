import type { Policy } from './policy.ts';
import { validateRegistration, type Refusal } from './validate.ts';

/**
 * How to run a game, as separate values for `spawn` without a shell. The environment is the whole of
 * the game's environment: the caller adds nothing from its own. One exception comes from Node itself,
 * which copies `NODE_V8_COVERAGE` into a child's environment when the spawning process has it set, so
 * that process must remove it from `process.env` first.
 */
export interface SpawnSpec {
  /** The absolute path the runtimes registry gives. */
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  /** Relative to the install root; resolved and checked by whoever opens it. */
  readonly workingDirectory: string;
  readonly shell: false;
}

export type SpawnSpecResult = { readonly ok: true; readonly spec: SpawnSpec } | { readonly ok: false; readonly reason: Refusal };

/**
 * Turns a registration into a spawn specification. It validates first, so there is no way to get a
 * specification for data the policy refuses.
 * @param registration - The untrusted registration data.
 * @param policy - The policy from the root-owned file.
 * @returns The specification, or why the registration is refused.
 */
export function spawnSpec(registration: unknown, policy: Policy): SpawnSpecResult {
  const result = validateRegistration(registration, policy);
  if (!result.ok) return result;
  const { definition } = result.registration;
  // Validation has established that the name is one of the registry's own keys.
  const executable = policy.runtimes[definition.executable] as string;
  const spec: SpawnSpec = {
    executable,
    args: [...definition.arguments],
    environment: { ...definition.environment },
    workingDirectory: definition.workingDirectory,
    shell: false,
  };
  return { ok: true, spec };
}
