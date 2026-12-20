import { mock, type Mock, spyOn } from 'bun:test';
import fs from 'fs';
import path from 'path';

export const clone = mock<typeof import('../../clone').clone>();
export const getCurrentHash = mock();
export const getLatestHash = mock();
export const getLatestCommitDate = mock();
export const getCachedObj = mock();
export const cacheObj = mock();
export const Snack = mock();

mock.module('../../clone', () => ({ clone, getCurrentHash, getLatestHash, getLatestCommitDate }));
mock.module('../../cacheSnackObj', () => ({ cacheObj, getCachedObj }));
mock.module('snack-sdk', () => ({ Snack }));

export function mockCloneDirectory(): Mock<typeof fs.promises.rm> {
  spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
  spyOn(fs.promises, 'mkdtemp').mockResolvedValue('clones/import-random');
  const paths: { realpath(filename: string): Promise<string> } = fs.promises;
  spyOn(paths, 'realpath').mockImplementation(async (filename) => path.resolve(filename));
  return spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
}
