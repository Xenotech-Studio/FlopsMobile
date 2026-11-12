/**
 * 默认服务端地址，与 FlopsDesktop 一致（固定生产网关）。
 */
export const DEFAULT_SERVER_URL = 'https://flops.xenotech.studio';
import { registerDeviceApiOrigin } from './utils/deviceAttribution';

export function normalizeServerUrl(url: string): string {
  const u = (url || '').trim();
  registerDeviceApiOrigin(u || DEFAULT_SERVER_URL);
  if (!u) return DEFAULT_SERVER_URL;
  return u.endsWith('/') ? u : `${u}/`;
}
