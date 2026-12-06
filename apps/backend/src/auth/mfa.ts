import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { generateSecret, generateURI, verify } from 'otplib';
import { ServiceUnavailableException } from '@nestjs/common';

export function isDevelopment(env: NodeJS.ProcessEnv = process.env) {
  return env['NODE_ENV'] === 'development' && env['APP_ENV'] !== 'production';
}

function encryptionKey(): Buffer {
  const value = process.env['MFA_ENCRYPTION_KEY'] ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new ServiceUnavailableException('Zwei-Faktor-Authentifizierung ist nicht konfiguriert.');
  }
  const key = Buffer.from(value, 'base64url');
  if (key.length !== 32) throw new ServiceUnavailableException('Zwei-Faktor-Authentifizierung ist nicht konfiguriert.');
  return key;
}

export function validateMfaConfiguration() {
  encryptionKey();
}

export function encryptSecret(secret: string, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(userId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptSecret(value: string, userId: string): string {
  const [version, iv, tag, ciphertext, ...extra] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext || extra.length) throw new Error('Invalid stored MFA secret.');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(userId, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function equalHash(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newChallenge() { return randomBytes(32).toString('base64url'); }
export function newEmailCode() { return String(randomInt(100_000_000)).padStart(8, '0'); }
export function newSecret() { return generateSecret(); }
export function authenticatorUri(secret: string, email: string) {
  return generateURI({ issuer: 'olconet', label: email, secret });
}

export async function verifyTotp(secret: string, code: string, lastStep: number | null): Promise<number | null> {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const result = await verify({ secret, token: code, epochTolerance: 30, ...(lastStep === null ? {} : { afterTimeStep: lastStep }) });
  if (!result.valid) return null;
  if (!('timeStep' in result)) throw new Error('Unexpected non-TOTP verification result.');
  return result.timeStep;
}

export function createBackupCodes() {
  const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex'));
  return { codes, hashes: codes.map(digest) };
}

export function consumeBackupCode(value: string, hashes: string[]): string[] | null {
  if (!/^[0-9a-f]{32}$/i.test(value)) return null;
  const candidate = digest(value.toLowerCase());
  const index = hashes.findIndex(hash => equalHash(hash, candidate));
  return index < 0 ? null : hashes.filter((_, position) => position !== index);
}
