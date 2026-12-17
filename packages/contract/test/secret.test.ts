import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, Secret, readCredential } from '../src/runtime/index.ts';

describe('Secret', () => {
  it('reveals its value only on request and never prints it', () => {
    const secret = new Secret('hunter2');
    expect(secret.reveal()).toBe('hunter2');
    expect(String(secret)).toBe('[redacted]');
    expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
    expect(inspect({ secret })).not.toContain('hunter2');
  });
});

describe('readCredential', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-cred-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a credential and strips one trailing newline', () => {
    writeFileSync(join(dir, 'token'), 'abc123\n');
    expect(readCredential('token', { CREDENTIALS_DIRECTORY: dir }).reveal()).toBe('abc123');
  });

  it.each([
    ['unset directory', 'token', false],
    ['missing file', 'absent', true],
    ['path traversal', '../token', true],
    ['dot name', '..', true],
  ])('fails on %s', (_label, name, withDir) => {
    const env: NodeJS.ProcessEnv = withDir ? { CREDENTIALS_DIRECTORY: dir } : {};
    expect(() => readCredential(name, env)).toThrow(ConfigError);
  });

  it('fails on an empty credential', () => {
    writeFileSync(join(dir, 'empty'), '\n');
    expect(() => readCredential('empty', { CREDENTIALS_DIRECTORY: dir })).toThrow(/is empty/);
  });
});
