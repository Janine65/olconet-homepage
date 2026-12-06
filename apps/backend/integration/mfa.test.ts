import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { generate } from 'otplib';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/http.js';
import { PrismaService } from '../src/prisma.service.js';
import { AuthService, tokenHash } from '../src/auth/auth.service.js';
import { hashPassword } from '../src/auth/password.js';
import { installTurnstileMock } from './turnstile-mock.js';

installTurnstileMock();

test('2FA-Einrichtung, Wiederherstellung und Entwicklungsmodus mit isoliertem PostgreSQL', async t => {
  const url = process.env['TEST_DATABASE_URL'];
  assert.ok(url && process.env['OLCONET_ISOLATED_TEST'] === '1');
  assert.equal(new URL(url).pathname, '/olconet_test');
  process.env['DATABASE_URL'] = url;
  process.env['NODE_ENV'] = 'test';
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, bodyParser: false });
  configureHttp(app);
  const prisma = app.get(PrismaService);
  const auth = app.get(AuthService);
  let emailCode = '';
  Object.defineProperty(auth, 'sendEnrolmentCode', {
    value: async (_email: string, code: string) => { emailCode = code; },
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  await prisma.loginThrottle.deleteMany();
  const password = 'mfa-test-password!';
  const user = await prisma.adminUser.create({
    data: { email: 'mfa@example.test', displayName: 'MFA', passwordHash: await hashPassword(password) },
  });
  const base = await app.getUrl();
  const headers = { Origin: 'http://localhost:18432', 'Content-Type': 'application/json', 'X-Olconet-Request': '1' };
  const login = () => fetch(`${base}/api/auth/login`, {
    method: 'POST', headers, body: JSON.stringify({ email: user.email, password, turnstileToken: 'test-token' }),
  });
  const verify = (challenge: string, code: string) => fetch(`${base}/api/auth/verify`, {
    method: 'POST', headers, body: JSON.stringify({ challenge, code }),
  });
  const me = (cookie: string) => fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });

  const legacyToken = randomBytes(32).toString('base64url');
  await prisma.adminSession.create({
    data: { tokenHash: tokenHash(legacyToken), userId: user.id, expiresAt: new Date(Date.now() + 60_000) },
  });
  assert.equal((await me(`olconet_session=${legacyToken}`)).status, 401);

  const initial = await login();
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('set-cookie'), null);
  const challenge = await initial.json();
  assert.equal(challenge.stage, 'email');
  assert.match(emailCode, /^\d{8}$/);
  const first = await verify(challenge.challenge, emailCode);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('set-cookie'), null);
  const setup = await first.json();
  assert.equal(setup.stage, 'setup');
  const otp = await generate({ secret: setup.secret });
  const second = await verify(challenge.challenge, otp);
  assert.equal(second.status, 200);
  const result = await second.json();
  assert.equal(result.backupCodes.length, 10);
  const cookie = second.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await me(cookie)).status, 200);
  const stored = await prisma.adminMfa.findUniqueOrThrow({ where: { userId: user.id } });
  assert.notEqual(stored.secret, setup.secret);
  assert.ok(!stored.backupHashes.includes(result.backupCodes[0]));
  assert.equal((await verify(challenge.challenge, otp)).status, 401);

  const retry = await (await login()).json();
  assert.equal(retry.stage, 'totp');
  assert.equal((await verify(retry.challenge, otp)).status, 400);
  assert.equal((await verify(retry.challenge, result.backupCodes[0])).status, 200);
  const simultaneous = await (await login()).json();
  const attempts = await Promise.all([
    verify(simultaneous.challenge, result.backupCodes[1]),
    verify(simultaneous.challenge, result.backupCodes[1]),
  ]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 401]);
  await prisma.loginThrottle.deleteMany({ where: { key: `mfa:${user.id}` } });
  const next = await (await login()).json();
  assert.equal((await verify(next.challenge, result.backupCodes[0])).status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await verify(next.challenge, 'wrong')).status, 400);
  assert.equal((await verify(next.challenge, result.backupCodes[2])).status, 429);

  process.env['NODE_ENV'] = 'development';
  const dev = await login();
  assert.equal(dev.status, 200);
  const devCookie = dev.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await me(devCookie)).status, 200);
  process.env['NODE_ENV'] = 'test';
  assert.equal((await me(devCookie)).status, 401);
});
