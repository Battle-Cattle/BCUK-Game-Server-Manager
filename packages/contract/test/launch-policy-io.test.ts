import { closeSync, fstatSync, mkdtempSync, readSync, rmSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadPolicy } from '../src/launch/index.ts';

// The real calls, wrapped so a test can make one fail after the file is open.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return { ...fs, fstatSync: vi.fn(fs.fstatSync), readSync: vi.fn(fs.readSync), closeSync: vi.fn(fs.closeSync) };
});

const failure = (): never => {
  throw new Error('EIO');
};

describe('loadPolicy when the open file fails', () => {
  const uid = Number.parseInt(String(process.getuid?.() ?? 0), 10);
  let dir: string;
  let path: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-policy-io-'));
    path = join(dir, 'policy.json');
    writeFileSync(path, '{}', { mode: 0o600 });
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['inspection', fstatSync],
    ['read', readSync],
  ])('refuses with a configuration error when the %s fails, and still closes', (_name, call) => {
    vi.mocked(closeSync).mockClear();
    vi.mocked(call).mockImplementationOnce(failure);
    expect(() => loadPolicy(path, uid)).toThrow(/GSM_POLICY_PATH: the policy file cannot be read/);
    expect(closeSync).toHaveBeenCalledTimes(1);
  });

  it('keeps its result when closing fails', () => {
    vi.mocked(closeSync).mockImplementationOnce(failure);
    expect(loadPolicy(path, uid).environment).toEqual([]);
  });
});
