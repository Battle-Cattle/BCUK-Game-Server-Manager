import { CapabilityError, capabilityReport, isFresh, type AdapterContext, type AdapterServer, type GameAdapter, type PlayerCountResult } from '@gsm/contract';
import { createMockAdapter, createMockCountSource, runAdapterConformance } from '@gsm/contract/testing';
import { describe, expect, it } from 'vitest';
import { AdapterRegistryError, createAdapterRegistry } from '../src/adapters/registry.ts';

const server: AdapterServer = { id: 's1', edition: 'mock', implementation: 'scripted', installDir: '/srv/s1', gameData: { motd: 'hi' } };
const ctx: AdapterContext = {
  clock: { now: () => new Date(0) },
  console: { sendRegistered: () => Promise.resolve() },
  inactivity: { hold: () => Promise.resolve() },
  backup: { armRelease: () => Promise.resolve() },
};

/**
 * Registers an adapter and returns the error code it was refused with.
 * @param adapter - The adapter.
 * @param allowTestAdapters - Whether the registry accepts test adapters.
 * @returns The refusal code, or undefined when accepted.
 */
function refusal(adapter: GameAdapter, allowTestAdapters = true): string | undefined {
  try {
    createAdapterRegistry({ allowTestAdapters }).register(adapter);
    return undefined;
  } catch (error) {
    if (error instanceof AdapterRegistryError) return error.code;
    throw error;
  }
}

describe('adapter registry', () => {
  it('registers, looks up by game id and lists descriptors', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter({ adapterId: 'mock-b' }));
    registry.register(createMockAdapter({ adapterId: 'mock-a' }));
    expect(registry.get('mock-a').describe().adapterId).toBe('mock-a');
    expect(registry.list().map((d) => d.adapterId)).toEqual(['mock-a', 'mock-b']);
    expect(() => { registry.get('nope'); }).toThrow(expect.objectContaining({ code: 'not_found' }) as Error);
  });

  it('rejects a duplicate id', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter());
    expect(() => { registry.register(createMockAdapter()); }).toThrow(expect.objectContaining({ code: 'duplicate_id' }) as Error);
  });

  it('refuses the mock adapter outside tests', () => {
    expect(refusal(createMockAdapter(), false)).toBe('test_adapter_refused');
  });

  it('rejects an unknown contract major and a malformed descriptor', () => {
    const base = createMockAdapter();
    const withDescriptor = (change: object): GameAdapter => ({ ...base, describe: () => ({ ...base.describe(), ...change }) });
    expect(refusal(withDescriptor({ contractVersion: { major: 2, minor: 0 } }))).toBe('unsupported_contract');
    expect(refusal(withDescriptor({ adapterId: 'Bad Id' }))).toBe('invalid_descriptor');
  });

  it('rejects declared capabilities with nothing behind them', () => {
    expect(refusal(createMockAdapter({ declared: { install: 'supported' } }))).toBe('capability_not_implemented');
    expect(refusal(createMockAdapter({ declared: { mods: 'supported' } }))).toBe('capability_not_implemented');
    expect(refusal(createMockAdapter({ declared: { 'players.manage': 'supported' } }))).toBeUndefined();
  });

  it('rejects inactivityShutdown without an inactivity-grade probe', () => {
    expect(refusal(createMockAdapter({ probe: { kind: 'none' } }))).toBe('capability_not_implemented');
    const cached = { kind: 'http-json', port: 'query', request: '/p', extractor: 'number-field', requestTimeoutMs: 1, maxAgeMs: 1, cacheAllowanceMs: 500 } as const;
    expect(refusal(createMockAdapter({ probe: cached }))).toBe('capability_not_implemented');
  });

  it('admits a count-only adapter whose descriptor has no probe, and decides the count per server', () => {
    const neither = createMockAdapter({ omitInformationalCount: true, declared: { inactivityShutdown: 'unsupported' } });
    const noDescriptorProbe: GameAdapter = { ...neither, describe: () => ({ ...neither.describe(), probe: { kind: 'none' } }) };
    expect(refusal(noDescriptorProbe)).toBeUndefined();
    expect(refusal(createMockAdapter({ omitInformationalCount: true }))).toBeUndefined();
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(noDescriptorProbe);
    expect(registry.capabilities('mock', server)['players.count']).toEqual({ state: 'supported' });
    const noLaunchProbe = createAdapterRegistry({ allowTestAdapters: true });
    noLaunchProbe.register({ ...noDescriptorProbe, buildLaunch: () => ({ ...neither.buildLaunch(server), probe: { kind: 'none' } }) });
    expect(noLaunchProbe.capabilities('mock', server)['players.count'].state).toBe('unavailable');
  });

  it('refuses an adapter with no configuration schema versions', () => {
    expect(refusal({ ...createMockAdapter(), configVersions: [] })).toBe('invalid_descriptor');
  });

  it('refuses an adapter whose configuration versions have a gap or no upgrade step, so the combined build still works', () => {
    const base = createMockAdapter();
    const first = base.configVersions[0];
    if (!first) throw new Error('the mock adapter has no configuration versions');
    expect(refusal({ ...base, configVersions: [{ ...first, version: 2 }] })).toBe('invalid_descriptor');
    expect(refusal({ ...base, configVersions: [first, { ...first, version: 2, upgrade: undefined }] })).toBe('invalid_descriptor');
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(base);
    expect(() => registry.configSchemas()).not.toThrow();
  });

  it('lowers inactivityShutdown per server when the count, the stop strategy or the launch fails the gate', () => {
    const lowered = (options: Parameters<typeof createMockAdapter>[0]): string => {
      const registry = createAdapterRegistry({ allowTestAdapters: true });
      registry.register(createMockAdapter(options));
      return registry.capabilities('mock', server).inactivityShutdown.state;
    };
    expect(lowered({})).toBe('supported');
    expect(lowered({ serverStates: { 'players.count': { state: 'unavailable', reason: 'management_connection_down' } } })).toBe('unavailable');
    expect(lowered({ launch: { stop: { kind: 'none' } } })).toBe('unavailable');
    expect(lowered({ launch: { probe: { kind: 'none' } } })).toBe('unavailable');
    expect(lowered({ failBuildLaunch: true })).toBe('unavailable');
  });

  it('keeps its own copy of the admitted descriptor', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter());
    const listed = registry.list()[0];
    if (listed) listed.capabilities.install = 'supported';
    expect(registry.list()[0]?.capabilities.install).toBe('unsupported');
    expect(registry.capabilities('mock', server).install).toEqual({ state: 'unsupported' });
  });

  it('reports every capability explicitly and never above the declaration', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    const liar = createMockAdapter({ serverStates: { install: { state: 'supported' } } });
    registry.register(liar);
    const report = registry.capabilities('mock', server);
    expect(Object.keys(report)).toHaveLength(Object.keys(capabilityReport()).length);
    expect(report.install).toEqual({ state: 'unsupported' });
    expect(report['players.count']).toEqual({ state: 'supported' });
  });

  it('lowers a state reported above an unavailable declaration, and refuses calls to non-supported capabilities', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter({ declared: { 'players.manage': 'unavailable' }, serverStates: { 'players.manage': { state: 'supported' } } }));
    expect(registry.capabilities('mock', server)['players.manage']).toEqual({ state: 'unavailable', reason: 'not_verified' });
    expect(() => { registry.require('mock', server, 'players.manage'); }).toThrow(expect.objectContaining({ code: 'capability_unavailable' }) as Error);
    expect(() => { registry.require('mock', server, 'worlds'); }).toThrow(CapabilityError);
    expect(() => { registry.require('mock', server, 'worlds'); }).toThrow(expect.objectContaining({ code: 'capability_unsupported' }) as Error);
    expect(() => { registry.require('mock', server, 'players.count'); }).not.toThrow();
  });

  it('builds the versioned configuration schemas from the adapters', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter());
    const schemas = registry.configSchemas();
    expect(schemas.currentVersion('mock')).toBe(1);
    expect(schemas.upgrade('mock', { version: 1, data: { motd: 'x' } }).data).toEqual({ motd: 'x' });
  });
});

describe('mock adapter', () => {
  it('conforms', async () => {
    expect(await runAdapterConformance(createMockAdapter(), ctx, [server])).toEqual([]);
  });

  it('is configurable and can fail', () => {
    const adapter = createMockAdapter({ launch: { arguments: ['other.mjs'] }, failBuildLaunch: false });
    expect(adapter.buildLaunch(server).arguments).toEqual(['other.mjs']);
    expect(() => createMockAdapter({ failBuildLaunch: true }).buildLaunch(server)).toThrow('buildLaunch failed');
  });

  it('simulates valid, stale and unavailable player counts', () => {
    const source = createMockCountSource(1000);
    expect(source.read()).toMatchObject({ status: 'unavailable', reason: 'not_ready' });
    source.setCount(0);
    const fresh = source.read();
    expect(fresh).toMatchObject({ status: 'ok', count: 0, validForMs: 1000 });
    expect(isFresh(fresh, 999)).toBe(true);
    expect(isFresh(fresh, 1000)).toBe(false);
    source.advance(1000);
    const stale = source.read();
    expect(stale).toMatchObject({ status: 'unavailable', reason: 'stale' });
    expect('count' in stale).toBe(false);
    expect(isFresh(stale, 0)).toBe(false);
    source.setCount(3);
    source.setUnavailable('timeout');
    source.advance(50);
    expect(source.read()).toMatchObject({ status: 'unavailable', reason: 'timeout', sinceMs: 50 });
  });
});

describe('conformance suite', () => {
  /**
   * Runs the suite and returns the checks that failed.
   * @param adapter - The adapter.
   * @returns The failed check names.
   */
  async function failed(adapter: GameAdapter): Promise<string[]> {
    return (await runAdapterConformance(adapter, ctx, [server])).map((f) => f.check);
  }

  it('flags a stop strategy none with a supported inactivity shutdown', async () => {
    expect(await failed(createMockAdapter({ launch: { stop: { kind: 'none' } } }))).toContain('inactivity-gate');
  });

  it('flags a non-zero cache allowance with no verifying test', async () => {
    const probe = { kind: 'http-json', port: 'query', request: '/p', extractor: 'number-field', requestTimeoutMs: 1, maxAgeMs: 1, cacheAllowanceMs: 500 } as const;
    expect(await failed(createMockAdapter({ probe, declared: { inactivityShutdown: 'unsupported' } }))).toContain('probe');
  });

  it('flags a report above the declaration, a bad launch definition and bad config versions', async () => {
    const base = createMockAdapter();
    const bad: GameAdapter = {
      ...base,
      capabilities: () => capabilityReport({ install: { state: 'supported' } }),
      buildLaunch: () => ({ ...base.buildLaunch(server), executable: '/bin/sh' }),
      configVersions: [{ version: 2, schema: base.configVersions[0]?.schema as never }],
    };
    expect(await failed(bad)).toEqual(expect.arrayContaining(['capability-report', 'capability-backing', 'launch', 'config-versions']));
  });

  it('flags a count that is not an InformationalCount', async () => {
    const bad = { ...createMockAdapter(), getInformationalCount: () => Promise.resolve({ status: 'ok', count: -1, source: 'x' } as never) };
    expect(await failed(bad)).toContain('player-count');
  });

  it('flags inactivityShutdown declared with a probe that is not inactivity-grade', async () => {
    const base = createMockAdapter();
    const bad: GameAdapter = { ...base, describe: () => ({ ...base.describe(), probe: { kind: 'none' } }) };
    expect(await failed(bad)).toContain('inactivity-gate');
  });

  it('returns the mock adapter\'s player list as partial', async () => {
    const adapter = createMockAdapter();
    expect(await adapter.getPlayerList?.(ctx, server)).toEqual({ names: [], complete: false });
  });

  it('flags a malformed or incomplete capability report without throwing', async () => {
    const base = createMockAdapter();
    const noReason = { ...base, capabilities: () => ({ ...base.capabilities(server), 'console.read': { state: 'unavailable' } }) as never };
    expect(await failed(noReason)).toEqual(['capability-report']);
    const missing = { ...base, capabilities: () => ({}) as never };
    expect(await failed(missing)).toEqual(['capability-report']);
  });

  it('flags a supported inactivity shutdown without a supported count or a launch probe', async () => {
    const countDown = createMockAdapter({ serverStates: { 'players.count': { state: 'unavailable', reason: 'management_connection_down' } } });
    expect(await failed(countDown)).toContain('inactivity-gate');
    expect(await failed(createMockAdapter({ launch: { probe: { kind: 'none' } } }))).toContain('inactivity-gate');
  });

  it('flags a probe that names a port the launch does not declare as loopback management or query', async () => {
    const publicPort = { name: 'query', protocol: 'tcp', purpose: 'query', exposure: 'public', default: 25590 } as const;
    expect(await failed(createMockAdapter({ launch: { ports: [publicPort] } }))).toContain('probe');
    expect(await failed(createMockAdapter({ launch: { ports: [] } }))).toContain('probe');
  });

  it('accepts a bind argument such as --bind', async () => {
    const port = { name: 'query', protocol: 'tcp', purpose: 'query', exposure: 'loopback', default: 25590, bindArgument: '--bind' } as const;
    expect(await failed(createMockAdapter({ launch: { ports: [port] } }))).toEqual([]);
  });

  it('flags an adapter with no configuration versions', async () => {
    expect(await failed({ ...createMockAdapter(), configVersions: [] })).toContain('config-versions');
  });

  it('flags a descriptor that does not validate', async () => {
    const base = createMockAdapter();
    expect(await failed({ ...base, describe: () => ({ ...base.describe(), adapterId: '' }) })).toEqual(['descriptor']);
  });

  it('flags a null report, a throwing buildLaunch and a descriptor without a probe, without throwing', async () => {
    const base = createMockAdapter();
    expect(await failed({ ...base, capabilities: () => null as never })).toEqual(['capability-report']);
    expect(await failed(createMockAdapter({ failBuildLaunch: true }))).toEqual(['launch']);
    const noProbe = { ...base, describe: () => ({ ...base.describe(), probe: undefined }) as never };
    expect(await failed(noProbe)).toEqual(['descriptor']);
  });

  it('flags a supported graceful stop with stop strategy none, and a supported count with no backing', async () => {
    expect(await failed(createMockAdapter({ launch: { stop: { kind: 'none' } }, declared: { inactivityShutdown: 'unsupported' } }))).toEqual(['capability-report']);
    const noBacking = createMockAdapter({ omitInformationalCount: true, launch: { probe: { kind: 'none' } }, declared: { inactivityShutdown: 'unsupported' } });
    expect(await failed(noBacking)).toContain('capability-report');
  });

  it('flags a UDP probe port, duplicate port names and an unverified launch probe allowance', async () => {
    const udp = { name: 'query', protocol: 'udp', purpose: 'query', exposure: 'loopback', default: 25590 } as const;
    expect(await failed(createMockAdapter({ launch: { ports: [udp] } }))).toContain('probe');
    const tcp = { ...udp, protocol: 'tcp' } as const;
    expect(await failed(createMockAdapter({ launch: { ports: [tcp, { ...tcp, default: 25591 }] } }))).toContain('launch');
    const probe = { kind: 'http-json', port: 'query', request: '/p', extractor: 'number-field', requestTimeoutMs: 1, maxAgeMs: 1, cacheAllowanceMs: 500 } as const;
    const base = createMockAdapter();
    const launchOnly: GameAdapter = { ...base, buildLaunch: () => ({ ...base.buildLaunch(server), probe }) };
    expect(await failed(launchOnly)).toContain('probe');
  });
});

/**
 * Runs the conformance suite and returns the checks that failed.
 * @param adapter - The adapter.
 * @returns The failed check names.
 */
async function failedChecks(adapter: GameAdapter): Promise<string[]> {
  return (await runAdapterConformance(adapter, ctx, [server])).map((failure) => failure.check);
}

describe('capability hardening', () => {
  it('shares one frozen unsupported state', () => {
    const report = capabilityReport();
    expect(Object.isFrozen(report.install)).toBe(true);
    expect(() => { (report.install as { state: string }).state = 'supported'; }).toThrow(TypeError);
  });

  it('lowers a graceful stop and a count the launch does not back, and fails closed when the launch cannot be built', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter({ launch: { stop: { kind: 'none' } } }));
    const lowered = registry.capabilities('mock', server);
    expect(lowered['lifecycle.gracefulStop']).toEqual({ state: 'unavailable', reason: 'not_verified' });
    expect(lowered.inactivityShutdown).toEqual({ state: 'unavailable', reason: 'not_verified' });
    const noBacking = createAdapterRegistry({ allowTestAdapters: true });
    noBacking.register(createMockAdapter({ omitInformationalCount: true, launch: { probe: { kind: 'none' } } }));
    expect(noBacking.capabilities('mock', server)['players.count']).toEqual({ state: 'unavailable', reason: 'not_verified' });
    const broken = createAdapterRegistry({ allowTestAdapters: true });
    broken.register(createMockAdapter({ failBuildLaunch: true }));
    const closed = broken.capabilities('mock', server);
    expect(closed['lifecycle.gracefulStop'].state).toBe('unavailable');
    expect(closed['players.count'].state).toBe('unavailable');
    expect(closed.inactivityShutdown.state).toBe('unavailable');
  });

  it('lowers a count and an inactivity shutdown whose probe names no usable launch port', () => {
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register(createMockAdapter({ omitInformationalCount: true, launch: { ports: [] } }));
    const report = registry.capabilities('mock', server);
    expect(report['players.count'].state).toBe('unavailable');
    expect(report.inactivityShutdown.state).toBe('unavailable');
    const withMethod = createAdapterRegistry({ allowTestAdapters: true });
    withMethod.register(createMockAdapter({ launch: { ports: [] } }));
    const kept = withMethod.capabilities('mock', server);
    expect(kept['players.count']).toEqual({ state: 'supported' });
    expect(kept.inactivityShutdown.state).toBe('unavailable');
  });

  it('fails closed on an invalid launch and on a malformed reported state', () => {
    const base = createMockAdapter();
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register({ ...base, buildLaunch: () => ({ ...base.buildLaunch(server), executable: '/bin/sh' }) });
    expect(registry.capabilities('mock', server).inactivityShutdown.state).toBe('unavailable');
    const malformed = createAdapterRegistry({ allowTestAdapters: true });
    malformed.register({ ...base, capabilities: () => ({ ...base.capabilities(server), 'console.read': 'supported' as never, 'console.send': null as never }) });
    const report = malformed.capabilities('mock', server);
    expect(report['console.read']).toEqual({ state: 'unavailable', reason: 'not_verified' });
    expect(report['console.send']).toEqual({ state: 'unavailable', reason: 'not_verified' });
  });

  it('turns adapter callbacks that throw or reject into conformance failures', async () => {
    const base = createMockAdapter();
    const boom = (): never => {
      throw new Error('boom');
    };
    expect(await failedChecks({ ...base, describe: boom })).toEqual(['descriptor']);
    expect(await failedChecks({ ...base, capabilities: boom })).toEqual(['capability-report']);
    expect(await failedChecks({ ...base, getInformationalCount: () => Promise.reject(new Error('boom')) })).toEqual(['player-count']);
    let calls = 0;
    const later: GameAdapter = {
      ...base,
      describe: () => {
        calls += 1;
        return calls > 1 ? boom() : base.describe();
      },
    };
    expect(await failedChecks(later)).toContain('descriptor');
    let reading = false;
    const lateDescribe: GameAdapter = {
      ...base,
      capabilities: (target) => {
        reading = true;
        return base.capabilities(target);
      },
      describe: () => (reading ? boom() : base.describe()),
    };
    expect(await failedChecks(lateDescribe)).toEqual(['descriptor']);
    const badCount = { ...base, describe: boom, getInformationalCount: () => Promise.resolve({ status: 'ok', count: -1, source: 'x' } as never) };
    expect(await failedChecks(badCount)).toEqual(['descriptor', 'player-count']);
  });

  it('lowers every capability when the adapter returns no report, and rejects a readiness port the launch does not declare', async () => {
    const base = createMockAdapter();
    const registry = createAdapterRegistry({ allowTestAdapters: true });
    registry.register({ ...base, capabilities: () => null as never });
    const report = registry.capabilities('mock', server);
    expect(report['console.read']).toEqual({ state: 'unavailable', reason: 'not_verified' });
    expect(report.install).toEqual({ state: 'unsupported' });
    const readiness = { kind: 'port-listening', port: 'missing', timeoutMs: 60_000 } as const;
    expect(await failedChecks(createMockAdapter({ launch: { readiness } }))).toEqual(['launch']);
    const declared = { kind: 'port-listening', port: 'query', timeoutMs: 60_000 } as const;
    expect(await failedChecks(createMockAdapter({ launch: { readiness: declared } }))).toEqual([]);
    const closed = createAdapterRegistry({ allowTestAdapters: true });
    closed.register(createMockAdapter({ launch: { readiness } }));
    expect(closed.capabilities('mock', server)['lifecycle.gracefulStop'].state).toBe('unavailable');
  });

  it('rejects an invalid mock count window', () => {
    expect(() => createMockCountSource(Number.NaN)).toThrow(RangeError);
    expect(() => createMockCountSource(-1)).toThrow(RangeError);
    expect(() => createMockCountSource(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => createMockCountSource(0)).not.toThrow();
  });

  it('rejects invalid mock count input', () => {
    const source = createMockCountSource(1000);
    expect(() => { source.setCount(-1); }).toThrow(RangeError);
    expect(() => { source.setCount(1.5); }).toThrow(RangeError);
    expect(() => { source.advance(-1); }).toThrow(RangeError);
    expect(() => { source.advance(Number.NaN); }).toThrow(RangeError);
  });

  it('never treats a sample at or past its maximum age as fresh', () => {
    const sample = (ageMs: number): PlayerCountResult => ({ status: 'ok', count: 0, source: 'x', ageMs, maxAgeMs: 1000, validForMs: 5000, sampledAt: '2026-12-18T00:00:00Z' });
    expect(isFresh(sample(900), 99)).toBe(true);
    expect(isFresh(sample(900), 100)).toBe(false);
    expect(isFresh(sample(1000), 0)).toBe(false);
  });

});
