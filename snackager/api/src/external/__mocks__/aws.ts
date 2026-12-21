import { mock } from 'bun:test';

export const s3 = { send: mock() };

// The name and input of each command sent to S3, in order
export function sent(): { command: string; input: Record<string, any> }[] {
  return s3.send.mock.calls.map(([command]) => ({
    command: command.constructor.name,
    input: command.input,
  }));
}

mock.module('../aws', () => ({ s3 }));
