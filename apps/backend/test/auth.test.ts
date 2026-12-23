import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAuthConfig } from '../src/auth/auth.config.js';
import { loginInput, normalizeEmail, passkeyResponseInput, validatePassword } from '../src/auth/auth.input.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { sessionToken, tokenHash } from '../src/auth/auth.service.js';
import { generate } from 'otplib';
import {
  consumeBackupCode, createBackupCodes, decryptSecret, encryptSecret, isDevelopment, newSecret, verifyTotp,
} from '../src/auth/mfa.js';

test('Origin-Konfiguration erlaubt lokales HTTP und aktiviert Secure nur bei HTTPS', () => {
  assert.deepEqual(readAuthConfig({}), { origin: 'http://localhost:18442', secure: false });
  assert.deepEqual(readAuthConfig({ NODE_ENV: 'production', ADMIN_ORIGIN: 'https://admin.example.com' }),
    { origin: 'https://admin.example.com', secure: true });
  assert.equal(readAuthConfig({ ADMIN_ORIGIN: 'http://127.0.0.1:18432' }).secure, false);
  for (const origin of ['https://admin.example.com/', 'http://admin.example.com', 'https://admin.example.com/path',
    'https://user:password@admin.example.com', 'invalid']) {
    assert.throws(() => readAuthConfig({ ADMIN_ORIGIN: origin }));
  }
  assert.throws(() => readAuthConfig({ NODE_ENV: 'production' }));
});

test('Anmeldedaten werden begrenzt, Kontoadressen normalisiert und unbekannte Felder abgelehnt', () => {
  assert.equal(normalizeEmail(' Janine@Example.com '), 'janine@example.com');
  assert.deepEqual(loginInput({ email: 'User@Example.com', password: 'pw', turnstileToken: 'token' }),
    { email: 'user@example.com', password: 'pw', turnstileToken: 'token' });
  for (const value of [null, [], {}, { email: 'invalid', password: 'pw' },
    { email: 'user@example.com', password: '', turnstileToken: 'token' },
    { email: 'user@example.com', password: 'pw', turnstileToken: 'token', role: 'admin' }]) {
    assert.throws(() => loginInput(value));
  }
  assert.throws(() => validatePassword('short', true));
  assert.equal(validatePassword('x'.repeat(128), true).length, 128);
  assert.throws(() => validatePassword('x'.repeat(129), true));
  assert.throws(() => validatePassword('\u00e4'.repeat(65)));
});

test('Passkey-Antworten enthalten einen gültigen Challenge-Token und Response-Objekt', () => {
  const challenge = 'a'.repeat(43);
  assert.deepEqual(passkeyResponseInput({ challenge, response: { id: 'credential-id' } }),
    { challenge, response: { id: 'credential-id' } });
  for (const value of [null, {}, { challenge: 'short', response: {} }, { challenge, response: null }]) {
    assert.throws(() => passkeyResponseInput(value));
  }
});

test('2FA-Geheimnisse sind verschlüsselt, Codes einmalig und Entwicklungstokens produktionsfremd', async t => {
  const previous = process.env['MFA_ENCRYPTION_KEY'];
  process.env['MFA_ENCRYPTION_KEY'] = Buffer.alloc(32, 1).toString('base64url');
  t.after(() => {
    if (previous === undefined) delete process.env['MFA_ENCRYPTION_KEY'];
    else process.env['MFA_ENCRYPTION_KEY'] = previous;
  });
  const secret = newSecret();
  const ciphertext = encryptSecret(secret, 'user-1');
  assert.notEqual(ciphertext, secret);
  assert.equal(decryptSecret(ciphertext, 'user-1'), secret);
  assert.throws(() => decryptSecret(ciphertext, 'user-2'));
  const token = await generate({ secret });
  const step = await verifyTotp(secret, token, null);
  assert.notEqual(step, null);
  assert.equal(await verifyTotp(secret, token, step), null);
  const backup = createBackupCodes();
  const remaining = consumeBackupCode(backup.codes[0], backup.hashes);
  assert.equal(remaining?.length, 9);
  assert.equal(consumeBackupCode(backup.codes[0], remaining!), null);
  assert.equal(isDevelopment({ NODE_ENV: 'development' }), true);
  assert.equal(isDevelopment({ NODE_ENV: 'development', APP_ENV: 'production' }), false);
  assert.equal(isDevelopment({ NODE_ENV: 'production' }), false);
});

test('Passwort-Hashes sind gesalzen, prüfbar und Klartext wird nicht gespeichert', async () => {
  const password = 'Long-test-password!';
  const a = await hashPassword(password);
  const b = await hashPassword(password);
  assert.notEqual(a, b);
  assert.equal(a.includes(password), false);
  assert.equal(await verifyPassword(password, a), true);
  assert.equal(await verifyPassword('incorrect', a), false);
  assert.equal(await verifyPassword(password, null), false);
  await assert.rejects(verifyPassword(password, 'corrupted'));
});

test('Session-Cookies sind strikt und nur Token-Hashes werden persistiert', () => {
  const token = 'a'.repeat(43);
  assert.equal(sessionToken(`other=value; olconet_session=${token}`), token);
  assert.equal(tokenHash(token).length, 64);
  assert.notEqual(tokenHash(token), token);
  for (const cookie of [undefined, 'olconet_session=short',
    `olconet_session=${token}; olconet_session=${token}`, `olconet_session=${'%'.repeat(43)}`]) {
    assert.equal(sessionToken(cookie), null);
  }
});
