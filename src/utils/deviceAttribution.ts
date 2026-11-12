import { getBeaconDeviceId } from './clientInstanceId';

const apiOrigins = new Set(['https://flops.xenotech.studio', 'https://doc.xenotech.studio', 'https://task.xenotech.studio']);

export function registerDeviceApiOrigin(base: string): void {
  try { apiOrigins.add(new URL(base).origin); } catch {}
}

export async function withDeviceAttribution(input: RequestInfo | URL, init?: RequestInit): Promise<RequestInit | undefined> {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try { url = new URL(rawUrl); } catch { return init; }
  if (!apiOrigins.has(url.origin) || !/^\/api(?:\/|$)/.test(url.pathname)) return init;
  const headers = new Headers(typeof input === 'object' && 'headers' in input ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  let identity = '';
  try { identity = (await getBeaconDeviceId()).replace(/[\s\u0000-\u001f\u007f]/g, '').slice(0, 128); } catch {}
  headers.delete('X-Flops-Device-Id');
  if (identity) headers.set('X-Flops-Device-Id', identity);
  return { ...init, headers, ...(identity ? { redirect: 'error' as const } : {}) };
}

export async function attributedWebSocketUrl(rawUrl: string): Promise<string> {
  const url = new URL(rawUrl);
  url.searchParams.delete('origin_device_id');
  try {
    const identity = (await getBeaconDeviceId()).replace(/[\s\u0000-\u001f\u007f]/g, '').slice(0, 128);
    if (identity) url.searchParams.set('origin_device_id', identity);
  } catch {}
  return url.toString();
}
