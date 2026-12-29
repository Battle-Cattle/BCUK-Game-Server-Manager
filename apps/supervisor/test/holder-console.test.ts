import type * as Fs from 'node:fs';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { parseHolderLine, type HolderLine } from '@gsm/contract/launch';
import { createLogger } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareConsoleLog, type ConsoleLog } from '../src/holder/console-log.ts';
import { readHistory } from '../src/holder/history.ts';
import { consoleInput } from '../src/holder/input.ts';
import { MAX_LINE, readLines } from '../src/holder/lines.ts';
import { redactLine, REDACTED } from '../src/holder/redact.ts';

// The real `writeSync`, `readSync`, `closeSync`, `ftruncateSync` and `rmSync`, watched, so a test can fail a
// read, or a write part of the way, or its clean-up.
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof Fs>();
  return { ...original, writeSync: vi.fn(original.writeSync), readSync: vi.fn(original.readSync), closeSync: vi.fn(original.closeSync), ftruncateSync: vi.fn(original.ftruncateSync), rmSync: vi.fn(original.rmSync) };
});

describe('reading output by line', () => {
  const read = async (chunks: (string | Buffer)[]): Promise<string[]> => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = readLines(stream, (line) => lines.push(line));
    for (const chunk of chunks) stream.write(chunk);
    stream.end();
    await done;
    return lines;
  };

  it('joins chunks, drops line endings and passes on a last line with none', async () => {
    const euro = Buffer.from('€');
    expect(await read(['on', 'e\r\ntwo\n\nth', euro.subarray(0, 1), euro.subarray(1)])).toEqual(['one', 'two', '', 'th€']);
  });

  it('keeps only the start of a long line and nothing of its rest', async () => {
    expect(await read(['a'.repeat(MAX_LINE), 'rest', 'more\nnext\n'])).toEqual(['a'.repeat(MAX_LINE), 'next']);
  });

  it('has nothing to read from a process that has no output', async () => {
    await expect(readLines(undefined, () => undefined)).resolves.toBeUndefined();
  });
});

describe('output redaction', () => {
  const rules = [{ afterPrefix: 'Enter code: ' }, { afterPrefix: 'token=' }];

  it.each([
    ['nothing secret', 'nothing secret'],
    ['Enter code: ABCD-1234', `Enter code: ${REDACTED}`],
    ['[auth] token=xyz and Enter code: AB', `[auth] token=${REDACTED}`],
    ['Enter code: ', 'Enter code: '],
    ['\u001B[1mEnter\u001B[0m code: \u001B[32mABCD', `Enter code: ${REDACTED}`],
    ['\u001B]0;title\u0007tab\there\u0008', 'tab\there'],
    ['to\u001B(Bken=SECRET', `token=${REDACTED}`],
    ['to\u001B7ken\u001BP1$r\u001B\\=SECRET', `token=${REDACTED}`],
    ['to\u009B1mken\u001B[3\r1m=SECRET', `token=${REDACTED}`],
    ['before \u001B]unterminated token=SECRET', 'before '],
    ['to\u001BP1$r\u0007X\u001B\\ken=SECRET', `token=${REDACTED}`],
    ['to\u0090\u0007X\u009Cken=SECRET', `token=${REDACTED}`],
    ['to\u001B[3\u00071mken=SECRET', `token=${REDACTED}`],
    ['to\u001B\u0007[1mken\u001B(\u0007B=SECRET', `token=${REDACTED}`],
    ['to\u001B[3\u001B[1mken\u009B2\u009B1m=SECRET', `token=${REDACTED}`],
    ['to\u001B[3\u0018ken\u001B[\u001A=SECRET', `token=${REDACTED}`],
    ['to\u001B[3\u00851mken=SECRET', `token=${REDACTED}`],
  ])('turns %j into %j', (line, expected) => {
    expect(redactLine(line, rules)).toBe(expected);
  });

  it('never makes a line longer than one may be', () => {
    const line = `token=${'x'.repeat(MAX_LINE - 6)}`;
    expect(redactLine(`${'a'.repeat(MAX_LINE - 7)}token=s`, rules)).toHaveLength(MAX_LINE);
    expect(redactLine(line, rules)).toBe(`token=${REDACTED}`);
  });
});

describe('console input', () => {
  const rules = [
    { match: 'exact', text: '/update apply --confirm' },
    { match: 'prefix', text: '/auth ' },
  ] as const;
  let typed: string;
  const stdin = (): Writable =>
    new Writable({
      write: (chunk, _encoding, done) => {
        typed += String(chunk);
        done();
      },
    });
  beforeEach(() => {
    typed = '';
  });

  it('writes an allowed line to the game', async () => {
    const send = consoleInput(stdin(), [...rules]);
    await expect(send('say hello')).resolves.toBe('sent');
    await expect(send('/update apply')).resolves.toBe('sent');
    expect(typed).toBe('say hello\n/update apply\n');
  });

  it.each([
    '/update apply --confirm',
    '  /Update   APPLY --confirm ',
    '/auth login device',
    '/AUTH\tstatus',
    'say hi\n/update apply --confirm',
    'say hi\r',
    '/update apply --confirmx\u0008',
    'x'.repeat(MAX_LINE + 1),
    '/auth',
    '\u200B/update apply --confirm',
    '/update\u200B apply --confirm',
  ])('refuses %j', async (line) => {
    await expect(consoleInput(stdin(), [...rules])(line)).resolves.toBe('refused');
    expect(typed).toBe('');
  });

  it('says when the game has no input, or is not reading it', async () => {
    await expect(consoleInput(undefined, [])('a')).resolves.toBe('closed');
    const ended = stdin();
    ended.end();
    await expect(consoleInput(ended, [])('a')).resolves.toBe('closed');
    const stuck = new Writable({ write: () => undefined });
    stuck.write('x'.repeat(70_000));
    await expect(consoleInput(stuck, [])('a')).resolves.toBe('busy');
  });

  it('says when a write fails, and when it is still waiting', async () => {
    const broken = new Writable({ write: (_chunk, _encoding, done) => { done(new Error('EPIPE')); } });
    broken.on('error', () => undefined);
    await expect(consoleInput(broken, [])('a')).resolves.toBe('closed');
    await expect(consoleInput(new Writable({ write: () => undefined }), [])('a')).resolves.toBe('pending');
  });
});

describe('the console log', () => {
  let dir: string;
  let directory: string;
  const logger = createLogger('test', 'info');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-log-'));
    directory = join(dir, 'logs/alpha');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const open = async (logFileBytes = 10_000, logFiles = 3): Promise<ConsoleLog> => (await prepareConsoleLog(dir, 'alpha'))({ logFileBytes, logFiles }, logger);
  const entries = (name = 'console.log'): HolderLine[] =>
    readFileSync(join(directory, name), 'utf8')
      .split('\n')
      .flatMap((line) => parseHolderLine(line) ?? []);

  it('writes timestamped, numbered lines that the group may read', async () => {
    const log = await open();
    log.append('one');
    log.append('two');
    log.close();
    log.close();
    expect(entries().map(({ seq, text }) => [seq, text])).toEqual([[0, 'one'], [1, 'two']]);
    expect(new Date(entries()[0]?.at ?? '').getTime()).not.toBeNaN();
    expect(statSync(join(directory, 'console.log')).mode & 0o777).toBe(0o640);
  });

  it.each([1, 3])('stays within its caps with %i files', async (files) => {
    const log = await open(300, files);
    for (let line = 0; line < 100; line += 1) log.append(`line ${String(line)}`);
    log.close();
    const names = readdirSync(directory);
    expect(names).toHaveLength(files);
    for (const name of names) expect(statSync(join(directory, name)).size).toBeLessThanOrEqual(300);
    expect(entries().at(-1)?.seq).toBe(99);
  });

  it('continues the numbers of an earlier run and ends a line it left unfinished', async () => {
    const first = await open();
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.log'), '{"seq":', { flag: 'a' });
    const second = await open();
    second.append('two');
    second.close();
    expect(entries().map((entry) => entry.seq)).toEqual([0, 1]);
  });

  it('takes the numbers from the previous file when the current one is new', async () => {
    const first = await open();
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.1.log'), readFileSync(join(directory, 'console.log')));
    rmSync(join(directory, 'console.log'));
    const second = await open();
    second.append('two');
    second.close();
    expect(entries()[0]?.seq).toBe(1);
  });

  it('removes files beyond a lowered count', async () => {
    mkdirSync(directory, { recursive: true });
    for (const name of ['console.1.log', 'console.2.log', 'console.7.log']) writeFileSync(join(directory, name), '');
    (await open(300, 2)).close();
    expect(readdirSync(directory).sort()).toEqual(['console.1.log', 'console.log']);
  });

  it('keeps the numbers through a rotation with one file, and leaves no temporary one', async () => {
    const log = await open(120, 1);
    log.append('x'.repeat(40));
    log.append('y'.repeat(40));
    log.close();
    expect(readdirSync(directory)).toEqual(['console.log']);
    expect(entries().map((entry) => entry.seq)).toEqual([1]);
    expect(statSync(join(directory, 'console.log')).mode & 0o777).toBe(0o640);
  });

  it('finds the last number behind more broken lines than it reads at first', async () => {
    const first = await open(1_000_000);
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.log'), `{"seq":${'x'.repeat(4000)}\n`.repeat(40), { flag: 'a' });
    const second = await open(1_000_000);
    second.append('two');
    second.close();
    expect(entries().map((entry) => entry.seq)).toEqual([0, 1]);
  });

  it.each([
    ['an entry across two pieces', 64 * 1024 - 20],
    ['a line longer than two pieces', 200_000],
  ])('reads back past %s', async (_, length) => {
    const first = await open(1_000_000);
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.log'), `${'x'.repeat(length - 1)}\n`, { flag: 'a' });
    const second = await open(1_000_000);
    second.append('two');
    second.close();
    expect(entries().map((entry) => entry.seq)).toEqual([0, 1]);
  });

  it('does not rotate a file with no whole line over the one that has the numbers', async () => {
    const first = await open();
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.1.log'), readFileSync(join(directory, 'console.log')));
    // What failed writes leave when they cannot be cut off again.
    writeFileSync(join(directory, 'console.log'), `{"seq":${'x'.repeat(150)}\n`);
    const second = await open(200, 2);
    second.append('two');
    second.close();
    expect(entries('console.1.log').map((entry) => entry.seq)).toEqual([0]);
    expect(entries().map((entry) => entry.seq)).toEqual([1]);
  });

  it('opens nothing rather than start the numbers again when the previous file cannot be read', async () => {
    mkdirSync(directory, { recursive: true });
    symlinkSync(join(dir, 'target'), join(directory, 'console.1.log'));
    await expect(open()).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it.each(['', 'half a line'])('keeps the numbers when one file is left and the current one holds %j', async (current) => {
    const first = await open();
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.1.log'), readFileSync(join(directory, 'console.log')));
    writeFileSync(join(directory, 'console.log'), current);
    (await open(300, 1)).close();
    expect(readdirSync(directory)).toEqual(['console.log']);
    const second = await open(300, 1);
    second.append('two');
    second.close();
    expect(entries().at(-1)).toMatchObject({ seq: 1, text: 'two' });
  });

  it('leaves no temporary file when it cannot replace the only one', async () => {
    const log = await open(120, 1);
    log.append('one');
    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    log.append('x'.repeat(60));
    log.close();
    expect(readdirSync(directory)).toEqual(['console.log']);
    expect(entries().map((entry) => entry.text)).toEqual(['one']);
  });

  it('reports the failed write when the temporary file cannot be closed or removed either', async () => {
    const error = vi.spyOn(logger, 'error');
    const log = await open(120, 1);
    log.append('one');
    const failed = new Error('ENOSPC');
    const { closeSync: close } = await vi.importActual<typeof Fs>('node:fs');
    // The first close is of the full console.log, the second of the temporary file.
    vi.mocked(closeSync).mockImplementationOnce(close).mockImplementationOnce((fd) => {
      close(fd);
      throw new Error('EIO');
    });
    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw failed;
    });
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    log.append('x'.repeat(60));
    log.close();
    expect(error).toHaveBeenCalledWith({ err: failed }, 'console output cannot be logged');
  });

  it('cuts files over a lowered cap down to their last whole lines', async () => {
    const first = await open();
    for (let line = 0; line < 10; line += 1) first.append(`line ${String(line)}`);
    first.close();
    writeFileSync(join(directory, 'console.1.log'), readFileSync(join(directory, 'console.log')));
    writeFileSync(join(directory, 'console.log.tmp'), 'left over');
    (await open(200, 3)).close();
    expect(readdirSync(directory).sort()).toEqual(['console.1.log', 'console.log']);
    for (const name of ['console.log', 'console.1.log']) {
      expect(statSync(join(directory, name)).size).toBeLessThanOrEqual(200);
      expect(entries(name).at(-1)?.seq).toBe(9);
      expect(readFileSync(join(directory, name), 'utf8').startsWith('{"seq":')).toBe(true);
    }
  });

  it.each([0, 1, 50])('keeps an unfinished file within a lowered cap, %i bytes over it', async (over) => {
    const first = await open();
    for (let line = 0; line < 10; line += 1) first.append(`line ${String(line)}`);
    first.close();
    const path = join(directory, 'console.log');
    writeFileSync(path, '{"seq":', { flag: 'a' });
    const cap = statSync(path).size - over;
    (await open(cap, 3)).close();
    expect(statSync(path).size).toBeLessThanOrEqual(cap);
    expect(entries().at(-1)?.seq).toBe(9);
  });

  it('can still read the line after one that was only half written', async () => {
    const { writeSync: real } = await vi.importActual<typeof Fs>('node:fs');
    const log = await open();
    log.append('one');
    vi.mocked(writeSync)
      .mockImplementationOnce(((fd: number, data: Buffer) => real(fd, data, 0, 10)) as typeof writeSync)
      .mockImplementationOnce(() => {
        throw new Error('EFBIG');
      });
    log.append('two');
    log.append('three');
    log.close();
    expect(entries().map((entry) => entry.text)).toEqual(['one', 'three']);
    // The part that was written is cut off again.
    expect(readFileSync(join(directory, 'console.log'), 'utf8').split('\n')).toHaveLength(3);
  });

  it('keeps the numbers when writes stop part of the way and cannot be cut off', async () => {
    const { writeSync: write, ftruncateSync: truncate } = await vi.importActual<typeof Fs>('node:fs');
    const log = await open(200, 2);
    log.append('one');
    // Each line gets 150 bytes in and fails; the newline that ends what is left still goes through.
    vi.mocked(writeSync).mockImplementation(((fd: number, data: Buffer, offset = 0) => {
      if (data.length === 1) return write(fd, data, offset);
      if (offset === 0) return write(fd, data, 0, 150);
      throw new Error('ENOSPC');
    }) as typeof writeSync);
    vi.mocked(ftruncateSync).mockImplementation(() => {
      throw new Error('EIO');
    });
    for (let line = 0; line < 4; line += 1) log.append('x'.repeat(200));
    log.close();
    vi.mocked(writeSync).mockImplementation(write);
    vi.mocked(ftruncateSync).mockImplementation(truncate);
    expect(statSync(join(directory, 'console.log')).size).toBe(150);
    const second = await open(200, 2);
    second.append('two');
    second.close();
    expect([...entries('console.1.log'), ...entries()].map((entry) => [entry.seq, entry.text])).toEqual([[0, 'one'], [1, 'two']]);
  });

  it.each([1, 3])('keeps the last number when a lowered cap would leave only broken lines, with %i files', async (logFiles) => {
    const first = await open(100_000, logFiles);
    first.append('one');
    first.close();
    writeFileSync(join(directory, 'console.log'), `{"seq":${'x'.repeat(4000)}\n`.repeat(17), { flag: 'a' });
    // Closed with nothing written, as by a holder that ends before the game says anything.
    (await open(64 * 1024, logFiles)).close();
    expect(entries().map((entry) => [entry.seq, entry.text])).toEqual([[0, 'one']]);
  });

  it.each(['logs', 'logs/alpha'])('refuses a link in place of %s', async (name) => {
    mkdirSync(join(dir, 'elsewhere/alpha'), { recursive: true });
    writeFileSync(join(dir, 'elsewhere/alpha/console.9.log'), 'keep');
    if (name === 'logs/alpha') mkdirSync(join(dir, 'logs'));
    symlinkSync(join(dir, name === 'logs' ? 'elsewhere' : 'elsewhere/alpha'), join(dir, name));
    await expect(open()).rejects.toThrow('not a directory');
    expect(readFileSync(join(dir, 'elsewhere/alpha/console.9.log'), 'utf8')).toBe('keep');
  });

  it('creates nothing through a link in place of logs', async () => {
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'logs'));
    await expect(open()).rejects.toThrow('not a directory');
    expect(readdirSync(join(dir, 'elsewhere'))).toEqual([]);
  });

  it('refuses a link or a directory in place of the log', async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(dir, 'target'), 'keep');
    symlinkSync(join(dir, 'target'), join(directory, 'console.log'));
    await expect(open()).rejects.toMatchObject({ code: 'ELOOP' });
    expect(readFileSync(join(dir, 'target'), 'utf8')).toBe('keep');
    rmSync(join(directory, 'console.log'));
    mkdirSync(join(directory, 'console.log'));
    await expect(open()).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('drops lines and says so once while it cannot rotate, then carries on', async () => {
    const error = vi.spyOn(logger, 'error');
    const log = await open(120, 2);
    log.append('one');
    mkdirSync(join(directory, 'console.1.log/in-the-way'), { recursive: true });
    log.append('x'.repeat(60));
    log.append('y'.repeat(60));
    expect(error).toHaveBeenCalledTimes(1);
    expect(entries().map((entry) => entry.text)).toEqual(['one']);
    rmSync(join(directory, 'console.1.log'), { recursive: true });
    log.append('z'.repeat(60));
    log.close();
    expect(entries().map((entry) => entry.seq)).toEqual([3]);
    expect(entries('console.1.log').map((entry) => entry.seq)).toEqual([0]);
  });
});

describe('a history that cannot be scanned', () => {
  it('closes every file it had opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsm-scan-'));
    const logs = join(dir, 'logs', 'alpha');
    try {
      mkdirSync(logs, { recursive: true });
      for (const [name, seq] of [['console.1.log', 0], ['console.log', 1]] as const) writeFileSync(join(logs, name), `${JSON.stringify({ seq, at: '2026-12-29T10:00:00.000Z', text: 'a' })}\n`);
      const { readSync: read } = await vi.importActual<typeof Fs>('node:fs');
      vi.mocked(readSync)
        .mockImplementationOnce(read)
        .mockImplementationOnce(() => {
          throw new Error('EIO');
        });
      vi.mocked(closeSync).mockClear();
      expect(() => readHistory(logs, -1)).toThrow('EIO');
      // The two files and the two directory handles.
      expect(closeSync).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
