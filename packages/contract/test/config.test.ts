import { describe, expect, it } from 'vitest';
import Type from 'typebox';
import Value from 'typebox/value';
import { AbsolutePath, ConfigError, LogLevel, Port, SocketGroup, loadConfig, socketPathField } from '../src/runtime/index.ts';

const spec = {
  dir: { env: 'T_DIR', schema: AbsolutePath },
  port: { env: 'T_PORT', schema: Port, default: 3100 },
  level: { env: 'T_LEVEL', schema: LogLevel, default: 'info' },
  flag: { env: 'T_FLAG', schema: Type.Boolean(), default: false },
} as const;

/**
 * Loads the test spec and returns the problems it raised.
 * @param env - The environment to load.
 * @returns The problem lines, or an empty list when it loaded.
 */
function problemsFor(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(spec, env);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
}

describe('loadConfig', () => {
  it('converts strings to typed values and applies defaults', () => {
    const config = loadConfig(spec, { T_DIR: '/srv/x', T_PORT: '4000', T_FLAG: 'true' });
    expect(config).toEqual({ dir: '/srv/x', port: 4000, level: 'info', flag: true });
  });

  it('fails fast on a missing required value, treating an empty value as missing', () => {
    expect(problemsFor({})).toEqual(['T_DIR: is required but not set']);
    expect(problemsFor({ T_DIR: '' })).toEqual(['T_DIR: is required but not set']);
  });

  it('reports every problem at once, without echoing the values', () => {
    const problems = problemsFor({ T_DIR: 'relative/secret-looking', T_PORT: '80', T_LEVEL: 'loud' });
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).not.toContain('secret-looking');
    expect(problems[0]).toContain('T_DIR');
    expect(problems[1]).toContain('T_PORT');
    expect(problems[2]).toContain('T_LEVEL');
  });

  it('rejects malformed and out-of-range numbers', () => {
    expect(problemsFor({ T_DIR: '/a', T_PORT: 'abc' })[0]).toContain('T_PORT');
    expect(problemsFor({ T_DIR: '/a', T_PORT: '70000' })[0]).toContain('T_PORT');
    expect(problemsFor({ T_DIR: '/a', T_PORT: '3000.5' })[0]).toContain('T_PORT');
  });

  it.each(['/a/../b', '/a/./b', '//a', '/a//b', 'a/b', '/a\0b', '..', '/..', '/a\n/../b', '/a\n/./b'])('rejects the path %j', (path) => {
    expect(problemsFor({ T_DIR: path })[0]).toContain('T_DIR');
  });

  it.each(['/', '/a', '/a/b/', '/srv/gsm/servers', '/a/b.c/.hidden'])('accepts the path %j', (path) => {
    expect(problemsFor({ T_DIR: path })).toEqual([]);
  });

  it('describes the error with the problems listed', () => {
    const error = new ConfigError(['A: bad', 'B: worse']);
    expect(error.message).toBe('Invalid configuration:\n  - A: bad\n  - B: worse');
    expect(error.name).toBe('ConfigError');
  });
});

describe('socketPathField', () => {
  const socketSpec = { socket: socketPathField('T_SOCKET', '/run/gsm/x.sock') } as const;

  it('keeps the default and accepts a short path', () => {
    expect(loadConfig(socketSpec, {}).socket).toBe('/run/gsm/x.sock');
    expect(loadConfig(socketSpec, { T_SOCKET: `/run/${'a'.repeat(95)}` }).socket).toHaveLength(100);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const path = `/run/${'é'.repeat(60)}.sock`; // 70 characters, 130 bytes
    expect(() => loadConfig(socketSpec, { T_SOCKET: path })).toThrow(/at most 100 bytes/);
    expect(() => loadConfig(socketSpec, { T_SOCKET: `/run/${'a'.repeat(96)}` })).toThrow(/T_SOCKET/);
  });
});

describe('defaults are validated', () => {
  it('rejects a relative default path and an over-long default socket path', () => {
    const relative = { socket: socketPathField('T_SOCKET', 'relative.sock') } as const;
    expect(() => loadConfig(relative, {})).toThrow(/T_SOCKET/);
    const long = { socket: socketPathField('T_SOCKET', `/run/${'a'.repeat(96)}`) } as const;
    expect(() => loadConfig(long, {})).toThrow(/at most 100 bytes/);
  });

  it('collects an invalid default with the other problems', () => {
    const bad = {
      port: { env: 'T_PORT', schema: Port, default: 80 },
      dir: { env: 'T_DIR', schema: AbsolutePath },
    } as const;
    expect(() => loadConfig(bad, {})).toThrow(/T_PORT[\s\S]*T_DIR/);
  });
});

describe('SocketGroup', () => {
  it('accepts group names, machine accounts ending in $, and numeric IDs, and rejects the rest', () => {
    for (const ok of ['gsm-ipc', 'machine$', 'a', '1000', 'x'.repeat(32), `${'x'.repeat(31)}$`]) expect(Value.Check(SocketGroup, ok), ok).toBe(true);
    for (const bad of ['', '-lead', 'a$b', '$', 'two$$', 'x'.repeat(33), 'sp ace', 'a/b']) expect(Value.Check(SocketGroup, bad), bad).toBe(false);
  });
});
