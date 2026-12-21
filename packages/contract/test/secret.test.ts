import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, MAX_BEARER_LENGTH, Secret, readBearerCredential, readCredential } from '../src/runtime/index.ts';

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

describe('readBearerCredential', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-bearer-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a token of visible ASCII characters', () => {
    writeFileSync(join(dir, 'token'), 'aB3-_.~+/=!\n');
    expect(readBearerCredential('token', { CREDENTIALS_DIRECTORY: dir }).reveal()).toBe('aB3-_.~+/=!');
  });

  it.each([
    ['a space', 'two words'],
    ['a tab', 'a\tb'],
    ['an inner newline', 'a\nb'],
    ['a non-ASCII character', 'caf\u00e9'],
    ['a control character', 'a\u0001b'],
  ])('refuses a credential with %s, naming it but never its value', (_label, value) => {
    writeFileSync(join(dir, 'token'), value);
    const attempt = (): unknown => readBearerCredential('token', { CREDENTIALS_DIRECTORY: dir });
    expect(attempt).toThrow(/credential "token"/);
    expect(attempt).not.toThrow(value);
  });

  it('accepts the longest token and refuses one character more, naming the credential only', () => {
    writeFileSync(join(dir, 'longest'), 'a'.repeat(MAX_BEARER_LENGTH));
    expect(readBearerCredential('longest', { CREDENTIALS_DIRECTORY: dir }).reveal()).toHaveLength(MAX_BEARER_LENGTH);
    writeFileSync(join(dir, 'long'), 'a'.repeat(MAX_BEARER_LENGTH + 1));
    expect(() => readBearerCredential('long', { CREDENTIALS_DIRECTORY: dir })).toThrow(/credential "long": is longer than/);
  });

  it('still fails like readCredential when the credential is missing or empty', () => {
    writeFileSync(join(dir, 'empty'), '\n');
    expect(() => readBearerCredential('empty', { CREDENTIALS_DIRECTORY: dir })).toThrow(/is empty/);
    expect(() => readBearerCredential('absent', { CREDENTIALS_DIRECTORY: dir })).toThrow(ConfigError);
  });
});
