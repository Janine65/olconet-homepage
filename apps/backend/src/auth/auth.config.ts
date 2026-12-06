import { ConfigurationError } from '../config.js';
import { ServiceUnavailableException } from '@nestjs/common';

export function readAuthConfig(env: NodeJS.ProcessEnv) {
  const origin = env['ADMIN_ORIGIN'] ?? (env['NODE_ENV'] === 'production' ? '' : 'http://localhost:18442');
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new ConfigurationError('ADMIN_ORIGIN muss eine gültige Origin sein.');
  }

  if (url.origin !== origin || url.username || url.password) {
    throw new ConfigurationError('ADMIN_ORIGIN muss ohne Pfad, Zugangsdaten oder abschliessenden Slash angegeben werden.');
  }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) {
    throw new ConfigurationError('ADMIN_ORIGIN benötigt HTTPS; HTTP ist nur für localhost erlaubt.');
  }
  const secure = url.protocol === 'https:';
  return { origin, secure };
}

export function readLoginTurnstileConfig(env: NodeJS.ProcessEnv) {
  const siteKey = env['ADMIN_TURNSTILE_SITE_KEY']?.trim();
  const secretKey = env['ADMIN_TURNSTILE_SECRET_KEY']?.trim();
  if (!siteKey || !secretKey) {
    throw new ServiceUnavailableException('Sicherheitsprüfung vorübergehend nicht verfügbar.');
  }
  return { siteKey, secretKey, hostname: new URL(readAuthConfig(env).origin).hostname };
}
