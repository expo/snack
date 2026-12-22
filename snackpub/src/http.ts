export function handleHttpRequest(req: Request, url: URL, isReady: () => boolean): Response {
  if (req.method !== 'GET' && req.method !== 'OPTIONS') {
    return new Response(null, { status: 405 });
  }

  const { pathname } = url;
  if (pathname === '/status/live') {
    return new Response('Live', { status: 200 });
  }

  if (pathname === '/status/ready') {
    const ready = isReady();
    return new Response(ready ? 'Ready' : 'Unready', { status: ready ? 200 : 503 });
  }

  return new Response(null, { status: 404 });
}

export function getRemoteAddress(
  headers: Record<string, string | string[] | undefined>,
  fallbackAddress?: string,
): string | undefined {
  return (
    getFirstHeaderValue(headers['cf-connecting-ip']) ??
    getFirstHeaderValue(headers['x-real-ip']) ??
    getFirstHeaderValue(headers['x-forwarded-for']) ??
    fallbackAddress
  );
}

function getFirstHeaderValue(headerValue: string | string[] | undefined): string | undefined {
  const firstValue = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const trimmed = firstValue?.split(',', 1)[0]?.trim();
  return trimmed || undefined;
}
