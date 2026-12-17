import { describe, expect, it } from 'vitest';
import { ConfigError, EXIT_CONFIG, startService } from '../src/runtime/index.ts';

describe('startService', () => {
  it('returns 0 when the configuration loads', () => {
    expect(startService('svc', () => ({ logLevel: 'error' }), () => ({}))).toBe(0);
  });

  it('returns EXIT_CONFIG (78) for a ConfigError and rethrows anything else', () => {
    const invalid = (): { logLevel: string } => {
      throw new ConfigError(['X: bad']);
    };
    expect(startService('svc', invalid, () => ({}))).toBe(EXIT_CONFIG);
    expect(EXIT_CONFIG).toBe(78);
    const broken = (): { logLevel: string } => {
      throw new Error('boom');
    };
    expect(() => startService('svc', broken, () => ({}))).toThrow('boom');
  });
});
