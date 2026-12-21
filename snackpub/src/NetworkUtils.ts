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
  return firstValue?.split(/\s*,\s*/, 1)[0];
}
