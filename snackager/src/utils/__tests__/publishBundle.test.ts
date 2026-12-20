import { beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';

import config from '../../config';
import { s3, sent } from '../../external/__mocks__/aws';

const { publishBundle }: typeof import('../publishBundle') = require('../publishBundle');
const files = ['bundle.js', 'chunk.js'].map((path) => ({
  platform: 'ios',
  path,
  encoding: 'identity' as const,
  body: Buffer.from(path),
}));

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.DEBUG_LOCAL_FILES;
});

it('waits for outstanding uploads without publishing redirects or markers on failure', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const order: string[] = [];
  s3.send.mockRejectedValueOnce(new Error('upload failed')).mockImplementationOnce(async () => {
    await pending;
    order.push('finished');
  });
  const result = publishBundle(files, 'fixture', 'latest').catch((e) => order.push(e.message));
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await result;
  expect(order).toEqual(['finished', 'upload failed']);
  expect(sent().map(({ input }) => input.Key)).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
  ]);
});

it('writes all data before redirects and marks the version complete last', async () => {
  s3.send.mockResolvedValue({});
  await publishBundle(files, 'fixture', 'latest');
  expect(sent().map(({ input }) => input.Key)).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
    'latest-ios/bundle.js',
    'latest-ios/.done',
    'fixture-ios/.done',
  ]);
});

it('publishes no redirects without a latest handle', async () => {
  s3.send.mockResolvedValue({});
  await publishBundle(files, 'fixture');
  expect(sent().map(({ input }) => input.Key)).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
    'fixture-ios/.done',
  ]);
});

it('writes decoded files and markers to the output directory with local files', async () => {
  const { tmpdir } = config;
  config.tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-publish-'));
  process.env.DEBUG_LOCAL_FILES = '1';
  try {
    await publishBundle(
      [
        { platform: 'ios', path: 'bundle.js', encoding: 'gzip', body: gzipSync('ios bundle') },
        {
          platform: 'web',
          path: 'assets/icon.png',
          encoding: 'identity',
          body: Buffer.from('PNG'),
        },
      ],
      'fixture',
      'latest',
    );
    const output = path.join(config.tmpdir, 'output');
    const read = (filename: string): string => fs.readFileSync(path.join(output, filename), 'utf8');
    expect(fs.readdirSync(output).sort()).toEqual(['fixture-ios', 'fixture-web']);
    expect(read('fixture-ios/bundle.js')).toBe('ios bundle');
    expect(read('fixture-web/assets/icon.png')).toBe('PNG');
    expect(read('fixture-ios/.done')).toBe('');
    expect(read('fixture-web/.done')).toBe('');
    expect(s3.send).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(config.tmpdir, { recursive: true, force: true });
    config.tmpdir = tmpdir;
  }
});
