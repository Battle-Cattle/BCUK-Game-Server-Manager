import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSupervisorConfig } from '../src/config.ts';
import { run } from '../src/main.ts';

describe('supervisor startup', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-sup-'));
    writeFileSync(join(dir, 'supervisor-secret'), 'bearer\n');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads defaults and the credential', () => {
    const config = loadSupervisorConfig({ CREDENTIALS_DIRECTORY: dir });
    expect(config.stateDir).toBe('/var/lib/gsm-supervisor');
    expect(config.socketPath).toBe('/run/gsm/supervisor.sock');
    expect(config.ipcSecret.reveal()).toBe('bearer');
  });

  it('rejects a socket path over the Unix limit', () => {
    const env = { CREDENTIALS_DIRECTORY: dir, GSM_SOCKET_PATH: `/run/${'x'.repeat(100)}.sock` };
    expect(() => loadSupervisorConfig(env)).toThrow(/GSM_SOCKET_PATH/);
  });

  it('exits 0 on valid configuration and 78 on invalid configuration', () => {
    expect(run({ CREDENTIALS_DIRECTORY: dir })).toBe(0);
    expect(run({ CREDENTIALS_DIRECTORY: dir, GSM_LOG_LEVEL: 'loud' })).toBe(78);
    expect(run({})).toBe(78);
  });
});
