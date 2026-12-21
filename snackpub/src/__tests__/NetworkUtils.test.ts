import { describe, expect, it } from 'bun:test';
import type { IncomingMessage } from 'node:http';

import { getRemoteAddress } from '../NetworkUtils';

describe('getRemoteAddress', () => {
  it('resolves client IP precedence, comma-separated lists, arrays, and socket fallback', () => {
    const req = (
      headers: Record<string, string | string[] | undefined>,
      remoteAddress?: string,
    ): IncomingMessage => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;

    expect(
      getRemoteAddress(
        req({
          'cf-connecting-ip': '10.0.0.1',
          'x-real-ip': '10.0.0.2',
          'x-forwarded-for': '10.0.0.3',
        }),
      ),
    ).toBe('10.0.0.1');
    expect(getRemoteAddress(req({ 'x-real-ip': '10.0.0.2', 'x-forwarded-for': '10.0.0.3' }))).toBe(
      '10.0.0.2',
    );
    expect(getRemoteAddress(req({ 'x-forwarded-for': '10.0.0.1, 10.0.0.2' }))).toBe('10.0.0.1');
    expect(getRemoteAddress(req({ 'x-forwarded-for': ['10.0.0.4, 10.0.0.5', '10.0.0.6'] }))).toBe(
      '10.0.0.4',
    );
    expect(getRemoteAddress(req({ host: 'example.com' }, '127.0.0.1'))).toBe('127.0.0.1');
    expect(getRemoteAddress(req({}, undefined))).toBeUndefined();
  });
});
