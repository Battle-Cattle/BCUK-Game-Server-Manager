import type { ServerStateReport } from '@gsm/contract';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventNumbers } from '../src/lifecycle/epoch.ts';
import type { Sink, StreamSource } from '../src/ipc/stream.ts';
import { isRegistered } from '../src/lifecycle/handlers.ts';
import { StoreError, type DefinitionStore } from '../src/store/definitions.ts';
import { eventHandlers, type EventDeps } from '../src/lifecycle/events.ts';
import * as files from '../src/store/files.ts';
import type * as Files from '../src/store/files.ts';

vi.mock('../src/store/files.ts', async (importOriginal) => {
  const original = await importOriginal<typeof Files>();
  return { ...original, writeFileAtomically: vi.fn(original.writeFileAtomically) };
});

const SINCE = '2026-12-29T10:00:00.000Z';
const report = (serverId: string, state: ServerStateReport['state'], stopTimedOut = false): ServerStateReport => ({ serverId, state, desired: 'running', since: SINCE, stopTimedOut });

interface Event {
  serverId: string;
  state: string;
  stopTimedOut: boolean;
  at: string;
  seq: number;
}

let reports: ServerStateReport[] = [];
const leaving: (() => void)[] = [];
const log = { error: vi.fn() };

afterEach(() => {
  for (const leave of leaving.splice(0)) leave();
});

const listed = (registrationId?: string): ReturnType<EventDeps['states']> =>
  Promise.resolve(reports.map((each) => ({ report: each, ...(registrationId === undefined ? {} : { registrationId }) })));

let starts = 0;
const handlers = (change: Partial<EventDeps> = {}): ReturnType<typeof eventHandlers> =>
  eventHandlers({ numbers: { first: (starts += 1) * 2 ** 32, resumable: true }, states: () => listed(), registered: (id) => Promise.resolve(id !== 'nobody'), log: log as never, pollEventsMs: 10, ...change });

/**
 * Follows a stream, keeping what it is sent.
 * @param events - The handlers.
 * @param request - What is asked for.
 * @returns What arrives, as it arrives.
 */
async function follow(events: ReturnType<typeof eventHandlers>, request: object = {}): Promise<Event[]> {
  const source = await (events.streamEvents?.(request as never) as Promise<StreamSource>);
  const gone = new AbortController();
  const items: Event[] = [];
  const sink: Sink = {
    signal: gone.signal,
    send: (item) => {
      items.push(item as Event);
      return Promise.resolve(true);
    },
  };
  const done = source(sink);
  leaving.push(() => {
    gone.abort();
    void done;
  });
  return items;
}

const states = (items: Event[]): [string, string, boolean][] => items.map((item) => [item.serverId, item.state, item.stopTimedOut]);

describe('streamEvents', () => {
  it('gives each server’s state and then every change, a stop timing out included', async () => {
    reports = [report('alpha', 'running'), report('beta', 'stopped')];
    const items = await follow(handlers());
    await vi.waitFor(() => { expect(states(items)).toEqual([['alpha', 'running', false], ['beta', 'stopped', false]]); });
    expect(items[0]?.at).toBe(SINCE);
    reports = [report('alpha', 'stopping'), report('beta', 'stopped')];
    await vi.waitFor(() => { expect(items).toHaveLength(3); });
    reports = [report('alpha', 'stopping', true), report('beta', 'stopped')];
    await vi.waitFor(() => { expect(states(items).slice(2)).toEqual([['alpha', 'stopping', false], ['alpha', 'stopping', true]]); });
    expect(items[3]?.at).not.toBe(SINCE);
    expect(items.map((item) => item.seq)).toEqual(items.map((_item, index) => (items[0]?.seq ?? 0) + index));
  });

  it('gives only the server asked for, and refuses one that is not registered', async () => {
    reports = [report('alpha', 'running'), report('beta', 'stopped')];
    const events = handlers();
    const items = await follow(events, { serverId: 'beta' });
    await vi.waitFor(() => { expect(states(items)).toEqual([['beta', 'stopped', false]]); });
    await expect(follow(events, { serverId: 'nobody' })).rejects.toMatchObject({ code: 'unknown-server' });
  });

  it('gives a client that comes back the changes it missed, or every state when they are not kept', async () => {
    reports = [report('alpha', 'running')];
    const events = handlers({ kept: 2 });
    const first = await follow(events);
    await vi.waitFor(() => { expect(first).toHaveLength(1); });
    const seen = first[0]?.seq ?? 0;
    reports = [report('alpha', 'stopping')];
    await vi.waitFor(() => { expect(first).toHaveLength(2); });
    const resumed = await follow(events, { afterSeq: seen });
    await vi.waitFor(() => { expect(states(resumed)).toEqual([['alpha', 'stopping', false]]); });
    for (const state of ['stopped', 'starting', 'running'] as const) {
      reports = [report('alpha', state)];
      await vi.waitFor(() => { expect(first.at(-1)?.state).toBe(state); });
    }
    // Too old, of an earlier supervisor, and ahead of this one: each gets the state as it is.
    for (const afterSeq of [seen, 5, Number.MAX_SAFE_INTEGER]) {
      const items = await follow(events, { afterSeq });
      await vi.waitFor(() => { expect(states(items)).toEqual([['alpha', 'running', false]]); });
    }
  });

  it('does not repeat states when the changes after them are gone', async () => {
    reports = [report('alpha', 'running'), report('beta', 'running')];
    const events = handlers({ kept: 1 });
    const items = await follow(events);
    await vi.waitFor(() => { expect(items).toHaveLength(2); });
    reports = [report('alpha', 'running')];
    await sleep(60);
    expect(items).toHaveLength(2);
  });

  it('gives every state for a number of another supervisor', async () => {
    reports = [report('alpha', 'running')];
    const first = await follow(handlers());
    await vi.waitFor(() => { expect(first).toHaveLength(1); });
    const other = await follow(handlers(), { afterSeq: first[0]?.seq });
    await vi.waitFor(() => { expect(states(other)).toEqual([['alpha', 'running', false]]); });
  });

  it('forgets a removed server and goes on after the states cannot be read', async () => {
    reports = [report('alpha', 'running')];
    let failing = true;
    const events = handlers({ states: () => (failing ? Promise.reject(new Error('EIO')) : listed()) });
    const items = await follow(events);
    await vi.waitFor(() => { expect(log.error).toHaveBeenCalled(); });
    failing = false;
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    const seen = (items[0] as Event).seq;
    reports = [report('beta', 'stopped')];
    await vi.waitFor(() => { expect(states(items).at(-1)).toEqual(['beta', 'stopped', false]); });
    // Its changes go with it, for one that comes back too.
    for (const request of [{}, { afterSeq: seen }]) {
      const later = await follow(events, request);
      await vi.waitFor(() => { expect(states(later)).toEqual([['beta', 'stopped', false]]); });
    }
  });
});

describe('a registration that replaces another between two looks', () => {
  it('takes over none of its changes', async () => {
    reports = [report('alpha', 'running')];
    let registrationId = 'one';
    const events = handlers({ states: () => listed(registrationId) });
    const items = await follow(events);
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    reports = [report('alpha', 'stopped')];
    await vi.waitFor(() => { expect(items).toHaveLength(2); });
    registrationId = 'two';
    // The same state, and still a first one of its own.
    await vi.waitFor(() => { expect(items).toHaveLength(3); });
    expect(items[2]?.at).toBe(SINCE);
    const later = await follow(events, { afterSeq: items[0]?.seq });
    await vi.waitFor(() => { expect(later.map((item) => item.seq)).toEqual([items[2]?.seq]); });
  });
});

describe('a registration that cannot be read between two looks', () => {
  it("keeps none of the earlier one's changes", async () => {
    reports = [report('alpha', 'running')];
    let registrationId: string | undefined = 'one';
    const events = handlers({ states: () => listed(registrationId) });
    const items = await follow(events);
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    reports = [report('alpha', 'stopped')];
    await vi.waitFor(() => { expect(items).toHaveLength(2); });
    reports = [report('alpha', 'unknown')];
    registrationId = undefined;
    await vi.waitFor(() => { expect(states(items).at(-1)).toEqual(['alpha', 'unknown', false]); });
    const later = await follow(events, { afterSeq: items[0]?.seq });
    await vi.waitFor(() => { expect(states(later)).toEqual([['alpha', 'unknown', false]]); });
    // Looks that still cannot read it send nothing again.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(items).toHaveLength(3);
    // The one read again gets a first state of its own, though it is the same as the unread one.
    registrationId = 'two';
    await vi.waitFor(() => { expect(items).toHaveLength(4); });
    expect(items[3]?.at).toBe(SINCE);
  });
});

describe('whether an ID is registered', () => {
  const store = (read: () => Promise<unknown>): DefinitionStore => ({ read }) as unknown as DefinitionStore;

  it('counts a record that cannot be read, and passes another failure on', async () => {
    expect(await isRegistered(store(() => Promise.resolve(undefined)), 'alpha')).toBe(false);
    expect(await isRegistered(store(() => Promise.reject(new StoreError('corrupt'))), 'alpha')).toBe(true);
    await expect(isRegistered(store(() => Promise.reject(new Error('EIO'))), 'alpha')).rejects.toThrow('EIO');
  });
});

describe('eventNumbers', () => {
  const inStateDir = async (test: (dir: string) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'gsm-epoch-'));
    try {
      await test(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('takes the next count at each start, and begins again where none can be read', async () => {
    await inStateDir(async (dir) => {
      // Nothing to follow on from, so no number from before is taken.
      expect((await eventNumbers(dir, log)).resumable).toBe(false);
      // A known count, away from where it comes round.
      writeFileSync(join(dir, 'events-epoch'), '5');
      const { first, resumable } = await eventNumbers(dir, log);
      expect(resumable).toBe(true);
      expect(await eventNumbers(dir, log)).toEqual({ first: first + 2 ** 32, resumable: true });
      writeFileSync(join(dir, 'events-epoch'), String(2 ** 19 - 1));
      expect((await eventNumbers(dir, log)).first).toBe(2 ** 32);
      writeFileSync(join(dir, 'events-epoch'), 'nonsense');
      expect((await eventNumbers(dir, log)).resumable).toBe(false);
    });
  });

  it('numbers a start whose count cannot be kept apart from every other, and takes no number back', async () => {
    await inStateDir(async (dir) => {
      writeFileSync(join(dir, 'events-epoch'), '5');
      const { first } = await eventNumbers(dir, log);
      vi.mocked(files.writeFileAtomically).mockRejectedValueOnce(new Error('ENOSPC'));
      log.error.mockClear();
      const unkept = await eventNumbers(dir, log);
      expect(log.error).toHaveBeenCalled();
      expect(unkept.resumable).toBe(false);
      expect(unkept.first).toBeGreaterThanOrEqual(2 ** 51);
      // The next start takes the count the failed one could not keep, never its numbers.
      expect((await eventNumbers(dir, log)).first).toBe(first + 2 ** 32);
      reports = [report('alpha', 'running')];
      const events = handlers({ numbers: unkept });
      const items = await follow(events);
      await vi.waitFor(() => { expect(items).toHaveLength(1); });
      const again = await follow(events, { afterSeq: items[0]?.seq });
      await vi.waitFor(() => { expect(states(again)).toEqual([['alpha', 'running', false]]); });
    });
  });
});
