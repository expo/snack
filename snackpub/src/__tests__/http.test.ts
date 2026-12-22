import { describe, expect, it } from 'bun:test';

import { getRemoteAddress, handleHttpRequest } from '../http';

async function invoke(
  isReady: boolean,
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  const url = new URL(path, 'http://snackpub.example');
  const res = handleHttpRequest(new Request(url.href, { method }), url, () => isReady);
  return { status: res.status, body: await res.text() };
}

describe('http', () => {
  it('enforces read-only methods and routes liveness, readiness, and 404 responses', async () => {
    for (const method of ['DELETE', 'HEAD', 'POST', 'PUT']) {
      expect(await invoke(true, '/status/live', method)).toEqual({ status: 405, body: '' });
    }
    for (const method of ['GET', 'OPTIONS']) {
      expect(await invoke(true, '/status/live', method)).toEqual({ status: 200, body: 'Live' });
    }
    expect(await invoke(true, '/status/live?probe=1')).toEqual({ status: 200, body: 'Live' });
    expect(await invoke(true, '/status/ready')).toEqual({ status: 200, body: 'Ready' });
    expect(await invoke(false, '/status/ready')).toEqual({ status: 503, body: 'Unready' });
    expect(await invoke(true, '/unknown')).toEqual({ status: 404, body: '' });
  });

  it('resolves client IP precedence, comma-separated lists, arrays, and fallback address', () => {
    expect(
      getRemoteAddress({
        'cf-connecting-ip': '10.0.0.1',
        'x-real-ip': '10.0.0.2',
        'x-forwarded-for': '10.0.0.3',
      }),
    ).toBe('10.0.0.1');
    expect(getRemoteAddress({ 'x-real-ip': '10.0.0.2', 'x-forwarded-for': '10.0.0.3' })).toBe(
      '10.0.0.2',
    );
    expect(getRemoteAddress({ 'x-forwarded-for': ' 10.0.0.1 , 10.0.0.2' })).toBe('10.0.0.1');
    expect(getRemoteAddress({ 'x-forwarded-for': [' 10.0.0.4, 10.0.0.5', '10.0.0.6'] })).toBe(
      '10.0.0.4',
    );
    expect(
      getRemoteAddress(
        { 'cf-connecting-ip': '', 'x-real-ip': '   ', 'x-forwarded-for': ', 10.0.0.2' },
        '127.0.0.1',
      ),
    ).toBe('127.0.0.1');
    expect(getRemoteAddress({ host: 'example.com' }, '127.0.0.1')).toBe('127.0.0.1');
    expect(getRemoteAddress({})).toBeUndefined();
  });
});
