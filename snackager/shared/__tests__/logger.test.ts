import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import process from 'node:process';

import { UnbundleablePackageError } from '../errors';
import logger, { setLogFormat, setLogLevel } from '../logger';

// The fields of the API's record of a finished request
const request = (statusCode: number): object => ({
  req: { method: 'GET', url: '/bundle/fixture' },
  res: { statusCode },
  duration: 12.4,
});

describe('JSON log records', () => {
  let written: string[];

  beforeEach(() => {
    setLogFormat('google');
    setLogLevel(0);
    written = [];
    for (const stream of [process.stdout, process.stderr]) {
      spyOn(stream, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
    }
  });

  afterEach(() => {
    setLogFormat('text');
    setLogLevel(bunyan.WARN);
  });

  // Log one record and answer it as Cloud Logging reads it
  function record(fields: object): Record<string, any> {
    logger.error(fields, 'Something failed');
    expect(written).toHaveLength(1);
    return JSON.parse(written[0]);
  }

  it("gives Google Cloud each record's severity beside its level", () => {
    logger.info('Ready');
    logger.warn('Retrying');
    logger.error('Failed');
    logger.fatal('Stopping');
    logger.info(request(422), 'request finish');
    logger.info(request(500), 'request finish');

    expect(
      written.map((line) => {
        const { level, severity, message } = JSON.parse(line);
        return [level, severity, message];
      }),
    ).toEqual([
      [bunyan.INFO, 'INFO', 'Ready'],
      [bunyan.WARN, 'WARNING', 'Retrying'],
      [bunyan.ERROR, 'ERROR', 'Failed'],
      [bunyan.FATAL, 'CRITICAL', 'Stopping'],
      [bunyan.INFO, 'INFO', '--> GET /bundle/fixture 422 12ms'],
      [bunyan.INFO, 'ERROR', '--> GET /bundle/fixture 500 12ms'],
    ]);
  });

  it('writes an error with its name, message, stack without the repeated first line, and own fields', () => {
    const failure = new UnbundleablePackageError('Cannot resolve entry\nin index.js', {
      retryable: false,
    });

    const { error } = record({ error: failure });
    expect(JSON.parse(written[0])).not.toHaveProperty('msg');

    expect(error).toMatchObject({
      name: 'UnbundleablePackageError',
      message: 'Cannot resolve entry\nin index.js',
      retryable: false,
    });
    expect(error.stack).toStartWith('    at ');
    expect(error.stack).toContain('logger.test.ts');
  });

  it('writes the cause a failed fetch wraps and the errors an AggregateError holds', () => {
    const systemError = (message: string, code: string): Error =>
      Object.assign(new Error(message), { code });
    const failures = {
      fetch: new TypeError('fetch failed', {
        cause: systemError('connect ECONNREFUSED 127.0.0.1:443', 'ECONNREFUSED'),
      }),
      connect: new AggregateError(
        [
          systemError('connect ECONNREFUSED 127.0.0.1:443', 'ECONNREFUSED'),
          systemError('connect ENETUNREACH ::1:443', 'ENETUNREACH'),
        ],
        '',
      ),
      timeout: new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    };

    const { fetch, connect, timeout } = record(failures);

    expect(fetch).toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { name: 'Error', message: 'connect ECONNREFUSED 127.0.0.1:443', code: 'ECONNREFUSED' },
    });
    expect(connect).toMatchObject({
      name: 'AggregateError',
      errors: [{ code: 'ECONNREFUSED' }, { code: 'ENETUNREACH' }],
    });
    // An empty message leaves the name alone on the stack's first line, which is left out too
    expect(connect.stack).toStartWith('    at ');
    expect(timeout).toMatchObject({
      name: 'TimeoutError',
      message: 'The operation was aborted due to timeout',
    });
  });

  it('writes an error nested in other values, cycles, BigInts and other values without throwing', () => {
    const loop = new Error('Loop');
    loop.cause = loop;
    const cyclic: Record<string, unknown> = { name: 'cyclic' };
    cyclic.self = cyclic;

    const {
      builds,
      loop: self,
      cyclic: object,
      overflow,
      count,
    } = record({
      builds: [{ error: new RangeError('Too many') }],
      loop,
      cyclic,
      overflow: new Error('Overflow', { cause: 10n }),
      count: 3,
    });

    expect(builds).toMatchObject([{ error: { name: 'RangeError', message: 'Too many' } }]);
    expect(self).toMatchObject({ message: 'Loop', cause: '[Circular]' });
    expect(object).toEqual({ name: 'cyclic', self: '[Circular]' });
    expect(overflow).toMatchObject({ message: 'Overflow', cause: '10' });
    expect(count).toBe(3);
  });

  it("writes at most 8,192 characters of an error's message and stack", () => {
    const failure = new Error('x'.repeat(20_000));
    failure.stack = '    at build\n'.repeat(2_000);

    const { error } = record({ error: failure });
    expect(JSON.parse(written[0])).not.toHaveProperty('msg');

    expect(error.message).toBe('x'.repeat(8192) + '… (11808 more characters)');
    expect(error.stack).toStartWith('    at build\n');
    expect(error.stack).toEndWith(' more characters)');
    expect(error.stack.length).toBeLessThan(8300);
  });

  it('still writes the record when an error or a value cannot be written', () => {
    const unreadable = new Error('Unreadable');
    Object.defineProperty(unreadable, 'message', {
      get() {
        throw new Error('getter failed');
      },
    });
    const throwing = {
      toJSON: (): never => {
        throw new Error('toJSON failed');
      },
    };

    expect(record({ error: unreadable }).error).toBe('[An error that could not be described]');
    written.length = 0;
    expect(record({ value: throwing })).toMatchObject({
      level: bunyan.ERROR,
      severity: 'ERROR',
      message: 'Something failed',
      logError: "The record's other fields could not be written as JSON: Error: toJSON failed",
    });
  });
});

describe('where records go', () => {
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    process.env = { ...process.env };
    delete process.env.SNACKAGER_BUNDLER;
    setLogFormat('text');
    stdout = [];
    stderr = [];
    for (const [stream, written] of [
      [process.stdout, stdout],
      [process.stderr, stderr],
    ] as const) {
      spyOn(stream, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
    }
  });

  afterEach(() => {
    setLogLevel(bunyan.WARN);
  });

  it('writes every record by default, information to stdout and problems to stderr', () => {
    setLogLevel(bunyan.WARN);
    logger.info('Skipped');
    setLogLevel();
    logger.info('Ready');
    logger.warn('Retrying');
    expect(stdout).toEqual(['INFO: Ready\n']);
    expect(stderr).toEqual(['WARN: Retrying\n']);
  });

  it('writes everything to stderr in the sandboxed bundler, whose stdout carries its frames', () => {
    setLogLevel();
    process.env = { ...process.env, SNACKAGER_BUNDLER: '1' };
    logger.info('Installing');
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['INFO: Installing\n']);
  });

  it('describes a finished request and writes a 5xx response as an error', () => {
    setLogLevel();
    logger.info(request(404), 'request finish');
    logger.info(request(500), 'request finish');
    expect(stdout).toEqual(['INFO: --> GET /bundle/fixture 404 12ms\n']);
    expect(stderr).toEqual(['ERROR: --> GET /bundle/fixture 500 12ms\n']);
  });
});
