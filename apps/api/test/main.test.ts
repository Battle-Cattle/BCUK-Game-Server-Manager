import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiConfig } from '../src/config.ts';
import { run } from '../src/main.ts';

const valid = { GSM_MANAGER_ORIGIN: 'https://servers.example.org', GSM_GUILD_ID: '123456789012345678' };

describe('api startup', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-api-'));
    writeFileSync(join(dir, 'supervisor-secret'), 's1\n');
    writeFileSync(join(dir, 'manager-client-secret'), 's2\n');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads defaults, listeners and both credentials', () => {
    const config = loadApiConfig({ ...valid, CREDENTIALS_DIRECTORY: dir });
    expect(config).toMatchObject({ host: '127.0.0.1', port: 3100, servicePort: 3101, guildId: '123456789012345678' });
    expect(config.supervisorSecret.reveal()).toBe('s1');
    expect(config.managerClientSecret.reveal()).toBe('s2');
  });

  it('refuses a supervisor secret the bearer header cannot carry', () => {
    writeFileSync(join(dir, 'supervisor-secret'), 'two words\n');
    expect(() => loadApiConfig({ ...valid, CREDENTIALS_DIRECTORY: dir })).toThrow(/supervisor-secret/);
  });

  it.each([
    ['a non-loopback host', { GSM_API_HOST: '0.0.0.0' }],
    ['an invalid IPv4 octet', { GSM_API_HOST: '127.999.999.999' }],
    ['a hostname instead of an address', { GSM_API_HOST: 'localhost' }],
    ['an origin that is only a prefix', { GSM_MANAGER_ORIGIN: 'https://?' }],
    ['an origin with a port out of range', { GSM_MANAGER_ORIGIN: 'https://host.example:99999' }],
    ['an origin with a query', { GSM_MANAGER_ORIGIN: 'https://host.example?x=1' }],
    ['an origin with a fragment', { GSM_MANAGER_ORIGIN: 'https://host.example#x' }],
    ['an origin with a trailing slash', { GSM_MANAGER_ORIGIN: 'https://host.example/' }],
    ['a socket path over the byte limit', { GSM_SOCKET_PATH: `/run/${'é'.repeat(60)}.sock` }],
    ['an origin with a path', { GSM_MANAGER_ORIGIN: 'https://x.example/path' }],
    ['a plain-http remote origin', { GSM_MANAGER_ORIGIN: 'http://x.example' }],
    ['a short guild id', { GSM_GUILD_ID: '123' }],
    ['port 80', { GSM_API_PORT: '80' }],
  ])('rejects %s', (_label, override) => {
    expect(run({ ...valid, ...override, CREDENTIALS_DIRECTORY: dir })).toBe(78);
  });

  it('accepts ::1, another 127.x address and an https origin with a port', () => {
    const env = { ...valid, GSM_MANAGER_ORIGIN: 'https://servers.example.org:8443', CREDENTIALS_DIRECTORY: dir };
    expect(run({ ...env, GSM_API_HOST: '::1' })).toBe(0);
    expect(run({ ...env, GSM_API_HOST: '127.0.1.5' })).toBe(0);
  });

  it('accepts a localhost development origin and exits 0', () => {
    expect(run({ ...valid, GSM_MANAGER_ORIGIN: 'http://localhost:5173', CREDENTIALS_DIRECTORY: dir })).toBe(0);
  });

  it('requires the manager origin, guild id and credentials', () => {
    expect(run({ CREDENTIALS_DIRECTORY: dir })).toBe(78);
    expect(run(valid)).toBe(78);
  });
});
