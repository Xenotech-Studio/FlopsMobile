/** Extract only display fields; never stringify response bodies, validation input or ctx. */
export function httpErrorMessage(body: unknown, sensitiveValues: readonly string[] = []): string {
  const visit = (value: unknown, depth: number): string => {
    if (depth > 5) return '';
    if (typeof value === 'string') return value.trim() === '[object Object]' ? '' : value.trim();
    if (Array.isArray(value)) return value.slice(0, 5).map(v => visit(v, depth + 1)).filter(Boolean).join('\n');
    if (!value || typeof value !== 'object') return '';
    const record = value as Record<string, unknown>;
    for (const key of ['detail', 'message', 'msg', 'error']) {
      const message = visit(record[key], depth + 1);
      if (message) {
        const code = typeof record.code === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(record.code)
          ? record.code : '';
        return code && code !== message ? `${message} (${code})` : message;
      }
    }
    return typeof record.code === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(record.code) ? record.code : '';
  };
  let message = visit(body, 0);
  for (const secret of sensitiveValues) {
    if (secret) message = message.split(secret).join('[redacted]');
  }
  message = message
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    .replace(/((?:access_token|refresh_token|api_key|password|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]');
  return message.length > 600 ? `${message.slice(0, 600)}…` : message;
}
