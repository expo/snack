import { mock } from 'bun:test';

export const s3 = {
  deleteObject: mock(),
  getObject: mock(),
  putObject: mock(),
  upload: mock(),
};

mock.module('../aws', () => ({ s3 }));
