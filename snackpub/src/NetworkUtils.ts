import type { IncomingMessage } from 'node:http';

export function getRemoteAddress(req: IncomingMessage): string | undefined {
  return (
    getFirstHeaderValue(req.headers['cf-connecting-ip']) ??
    getFirstHeaderValue(req.headers['x-real-ip']) ??
    getFirstHeaderValue(req.headers['x-forwarded-for']) ??
    req.socket.remoteAddress
  );
}

function getFirstHeaderValue(headerValue: string | string[] | undefined): string | undefined {
  const firstValue = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return firstValue?.split(/\s*,\s*/, 1)[0];
}
