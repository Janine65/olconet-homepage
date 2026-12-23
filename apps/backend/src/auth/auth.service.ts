import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException, HttpException, HttpStatus, Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma.service.js';
import { hashPassword, verifyPassword } from './password.js';
import { Prisma } from '../generated/prisma/client.js';
import { createSmtpTransport, readContactSettings } from '../contact.service.js';
import {
  authenticatorUri, consumeBackupCode, createBackupCodes, decryptSecret, digest, encryptSecret, equalHash,
  isDevelopment, newChallenge, newEmailCode, newSecret, validateMfaConfiguration, verifyTotp,
} from './mfa.js';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { readAuthConfig } from './auth.config.js';

export const SESSION_SECONDS = 8 * 60 * 60;
export const SESSION_COOKIE = 'olconet_session';
export const publicUserSelect = { id: true, email: true, displayName: true } as const;
export type AuthUser = { id: string; email: string; displayName: string };

export function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function sessionToken(cookie: string | undefined) {
  const values = (cookie ?? '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (values.length !== 1) return null;
  const value = values[0].slice(SESSION_COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async limit(key: string, maximum: number, message = 'Zu viele Anmeldeversuche. Bitte in 15 Minuten erneut versuchen.') {
    // SQL-Identifikatoren lassen sich nicht binden; Schema sicher quotieren.
    const table = Prisma.raw(`"${this.prisma.databaseSchema.replace(/"/g, '""')}"."LoginThrottle"`);
    const rows = await this.prisma.$queryRaw<{ attempts: number }[]>`
      INSERT INTO ${table} AS throttle ("key", "attempts", "expiresAt")
      VALUES (${key}, 1, NOW() + INTERVAL '15 minutes')
      ON CONFLICT ("key") DO UPDATE SET
        "attempts" = CASE WHEN throttle."expiresAt" <= NOW()
          THEN 1 ELSE throttle."attempts" + 1 END,
        "expiresAt" = CASE WHEN throttle."expiresAt" <= NOW()
          THEN NOW() + INTERVAL '15 minutes' ELSE throttle."expiresAt" END
      RETURNING "attempts"
    `;
    if (rows[0].attempts > maximum) {
      throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async lockPassword(db: Prisma.TransactionClient, id: string) {
    const table = Prisma.raw(`"${this.prisma.databaseSchema.replace(/"/g, '""')}"."AdminUser"`);
    const [row] = await db.$queryRaw<{ passwordHash: string }[]>`
      SELECT "passwordHash" FROM ${table} WHERE "id" = ${id}::uuid FOR UPDATE
    `;
    return row?.passwordHash;
  }

  private async sendEnrolmentCode(email: string, code: string) {
    const settings = readContactSettings(process.env);
    if (!settings.smtpHost || !settings.smtpUser || !settings.smtpPassword || !settings.smtpFrom) {
      this.logger.error('SMTP für die 2FA-Einrichtung ist nicht konfiguriert.');
      throw new ServiceUnavailableException('Bestätigungsmail derzeit nicht verfügbar.');
    }
    try {
      await createSmtpTransport(settings).sendMail({
        from: settings.smtpFrom, to: email, subject: 'olconet: Bestätigung der 2FA-Einrichtung',
        text: `Dein Bestätigungscode lautet: ${code}\nEr ist zehn Minuten gültig.`,
      });
    } catch {
      this.logger.error('Bestätigungsmail für die 2FA-Einrichtung konnte nicht gesendet werden.');
      throw new ServiceUnavailableException('Bestätigungsmail konnte nicht gesendet werden.');
    }
  }

  private async createSession(db: Prisma.TransactionClient, user: AuthUser, previousToken: string | null, level: 'mfa' | 'passkey' | 'development') {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000);
    await db.adminSession.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    if (previousToken) await db.adminSession.deleteMany({ where: { tokenHash: tokenHash(previousToken) } });
    await db.adminSession.create({ data: { tokenHash: tokenHash(token), userId: user.id, expiresAt, authLevel: level } });
    return { token, user };
  }

  async login(email: string, password: string, previousToken: string | null) {
    await this.prisma.loginThrottle.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    // Persistente globale und kontobezogene Limits gelten auch nach Neustarts.
    await this.limit('global', 100);
    await this.limit(`email:${tokenHash(email)}`, 10);
    const user = await this.prisma.adminUser.findUnique({ where: { email } });
    if (!await verifyPassword(password, user?.passwordHash ?? null) || !user) {
      throw new UnauthorizedException('E-Mail-Adresse oder Passwort ist falsch.');
    }
    if (!isDevelopment()) {
      validateMfaConfiguration();
      const state = await this.prisma.adminMfa.findUnique({ where: { userId: user.id } });
      if (!state?.secret) await this.limit(`mfa-email:${user.id}`, 3, 'Bitte vor einer neuen Bestätigungsmail warten.');
    }
    return this.prisma.$transaction(async (db) => {
      // Kein Login mit einem Hash, der inzwischen durch Wechsel oder Reset ersetzt wurde.
      if (await this.lockPassword(db, user.id) !== user.passwordHash) {
        throw new UnauthorizedException('E-Mail-Adresse oder Passwort ist falsch.');
      }
      const publicUser = { id: user.id, email: user.email, displayName: user.displayName };
      if (isDevelopment()) {
        return { stage: 'complete' as const, ...(await this.createSession(db, publicUser, previousToken, 'development')) };
      }
      const current = await db.adminUser.findUnique({ where: { id: user.id } });
      if (!current || current.passwordHash !== user.passwordHash || current.email !== user.email) {
        throw new UnauthorizedException('E-Mail-Adresse oder Passwort ist falsch.');
      }
      const state = await db.adminMfa.findUnique({ where: { userId: user.id } });
      const challenge = newChallenge();
      const stage = state?.secret ? 'totp' as const : 'email' as const;
      const code = stage === 'email' ? newEmailCode() : null;
      const data = {
        challengeHash: digest(challenge), challengeExpires: new Date(Date.now() + 10 * 60 * 1000),
        challengeContext: digest(`${current.id}\0${current.email}\0${current.passwordHash}`),
        challengeStage: stage, emailCodeHash: code ? digest(`${challenge}:${code}`) : null, pendingSecret: null,
      };
      await db.adminMfa.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
      if (code) await this.sendEnrolmentCode(current.email, code);
      return { stage, challenge };
    }, { timeout: 45_000 });
  }

  async verifyChallenge(challenge: string, code: string, previousToken: string | null) {
    await this.limit('mfa:global', 100);
    const hash = digest(challenge);
    const existing = await this.prisma.adminMfa.findUnique({ where: { challengeHash: hash } });
    if (!existing) throw new UnauthorizedException('Anmeldung abgelaufen. Bitte erneut anmelden.');
    await this.limit(`mfa:${existing.userId}`, 5, 'Zu viele Versuche. Bitte in 15 Minuten erneut versuchen.');
    const result = await this.prisma.$transaction(async db => {
      await this.lockPassword(db, existing.userId);
      const user = await db.adminUser.findUnique({ where: { id: existing.userId } });
      const state = await db.adminMfa.findUnique({ where: { userId: existing.userId } });
      if (!user || !state || state.challengeHash !== hash || !state.challengeExpires ||
          state.challengeExpires <= new Date() ||
          state.challengeContext !== digest(`${user.id}\0${user.email}\0${user.passwordHash}`)) {
        throw new UnauthorizedException('Anmeldung abgelaufen. Bitte erneut anmelden.');
      }
      if (state.challengeStage === 'email') {
        if (!state.emailCodeHash || !equalHash(state.emailCodeHash, digest(`${challenge}:${code}`))) {
          throw new BadRequestException('Der Code ist ungültig oder wurde bereits verwendet.');
        }
        const secret = newSecret();
        await db.adminMfa.update({
          where: { userId: user.id }, data: {
            pendingSecret: encryptSecret(secret, user.id), emailCodeHash: null, challengeStage: 'setup',
          },
        });
        return { stage: 'setup' as const, challenge, secret, uri: authenticatorUri(secret, user.email) };
      }
      if (state.challengeStage !== 'setup' && state.challengeStage !== 'totp') {
        throw new UnauthorizedException('Anmeldung abgelaufen. Bitte erneut anmelden.');
      }
      const encrypted = state.challengeStage === 'setup' ? state.pendingSecret : state.secret;
      if (!encrypted) throw new UnauthorizedException('Anmeldung abgelaufen. Bitte erneut anmelden.');
      const step = await verifyTotp(decryptSecret(encrypted, user.id), code, state.lastStep);
      const remaining = state.challengeStage === 'totp' ? consumeBackupCode(code, state.backupHashes) : null;
      if (step === null && remaining === null) {
        throw new BadRequestException('Der Code ist ungültig oder wurde bereits verwendet.');
      }
      const backup = state.challengeStage === 'setup' ? createBackupCodes() : null;
      await db.adminMfa.update({
        where: { userId: user.id },
        data: {
          secret: state.challengeStage === 'setup' ? encrypted : state.secret,
          backupHashes: backup?.hashes ?? remaining ?? state.backupHashes,
          lastStep: step ?? state.lastStep,
          challengeHash: null, challengeExpires: null, challengeContext: null, challengeStage: null,
          emailCodeHash: null, pendingSecret: null,
        },
      });
      const session = await this.createSession(db, { id: user.id, email: user.email, displayName: user.displayName }, previousToken, 'mfa');
      return { stage: 'complete' as const, ...session, backupCodes: backup?.codes ?? null };
    });
    if (result.stage === 'complete') {
      await this.prisma.loginThrottle.deleteMany({ where: { key: `mfa:${existing.userId}` } });
    }
    return result;
  }

  async changePassword(id: string, token: string | null, currentPassword: string, newPassword: string) {
    if (!token) throw new UnauthorizedException('Bitte anmelden.');
    await this.prisma.loginThrottle.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    const message = 'Zu viele Passwortversuche. Bitte in 15 Minuten erneut versuchen.';
    await this.limit('password:global', 100, message);
    await this.limit(`password:${id}`, 10, message);
    const user = await this.prisma.adminUser.findUnique({ where: { id }, select: { passwordHash: true } });
    if (!user) throw new UnauthorizedException('Bitte anmelden.');
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      throw new BadRequestException('Das aktuelle Passwort ist falsch.');
    }
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.$transaction(async db => {
      const currentHash = await this.lockPassword(db, id);
      const session = await db.adminSession.findUnique({ where: { tokenHash: tokenHash(token) } });
      if (currentHash !== user.passwordHash || session?.userId !== id || session.expiresAt <= new Date()) {
        throw new UnauthorizedException('Bitte erneut anmelden.');
      }
      await db.adminUser.update({ where: { id }, data: { passwordHash } });
      await db.adminSession.deleteMany({ where: { userId: id } });
    });
  }

  async userForToken(token: string | null): Promise<AuthUser | null> {
    if (!token) return null;
    const session = await this.prisma.adminSession.findUnique({
      where: { tokenHash: tokenHash(token) },
      include: { user: { select: { ...publicUserSelect, mfa: { select: { secret: true } } } } },
    });
    if (!session || session.expiresAt <= new Date()) return null;
    if (!['mfa', 'passkey'].includes(session.authLevel) && !(session.authLevel === 'development' && isDevelopment())) return null;
    if (session.authLevel === 'mfa' && !session.user.mfa?.secret) return null;
    const { mfa: _mfa, ...user } = session.user;
    return user;
  }

  async logout(token: string | null) {
    if (token) await this.prisma.adminSession.deleteMany({ where: { tokenHash: tokenHash(token) } });
  }

  async passkeyRegistrationOptions(id: string, token: string | null) {
    if (!token) throw new UnauthorizedException('Bitte anmelden.');
    const session = await this.prisma.adminSession.findUnique({ where: { tokenHash: tokenHash(token) } });
    if (!session || session.userId !== id || session.expiresAt <= new Date()) throw new UnauthorizedException('Bitte erneut anmelden.');
    const user = await this.prisma.adminUser.findUniqueOrThrow({ where: { id } });
    const passkeys = await this.prisma.adminPasskey.findMany({ where: { userId: id }, select: { credentialId: true, transports: true } });
    const config = readAuthConfig(process.env);
    const rpID = new URL(config.origin).hostname;
    const challenge = randomBytes(32).toString('base64url');
    await this.prisma.passkeyChallenge.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await this.prisma.passkeyChallenge.create({
      data: { challengeHash: digest(challenge), expiresAt: new Date(Date.now() + 5 * 60 * 1000), purpose: 'registration', userId: id },
    });
    const options = await generateRegistrationOptions({
      rpName: 'olconet Verwaltung',
      rpID,
      userName: user.email,
      userDisplayName: user.displayName,
      userID: Buffer.from(id),
      challenge: Buffer.from(challenge, 'base64url'),
      excludeCredentials: passkeys.map(passkey => ({
        id: passkey.credentialId,
        transports: passkey.transports as ('ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb')[],
      })),
      authenticatorSelection: { residentKey: 'preferred', requireResidentKey: false, userVerification: 'required' },
    });
    return { challenge, options };
  }

  async passkeyRegistrationVerify(id: string, token: string | null, challenge: string, response: RegistrationResponseJSON) {
    if (!token) throw new UnauthorizedException('Bitte anmelden.');
    const session = await this.prisma.adminSession.findUnique({ where: { tokenHash: tokenHash(token) } });
    if (!session || session.userId !== id || session.expiresAt <= new Date()) throw new UnauthorizedException('Bitte erneut anmelden.');
    const challengeHash = digest(challenge);
    const pending = await this.prisma.passkeyChallenge.findUnique({ where: { challengeHash } });
    if (!pending || pending.userId !== id || pending.purpose !== 'registration' ||
      pending.expiresAt <= new Date()) throw new BadRequestException('Die Passkey-Einrichtung ist abgelaufen.');
    const config = readAuthConfig(process.env);
    const rpID = new URL(config.origin).hostname;
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: config.origin,
      expectedRPID: rpID,
      requireUserPresence: true,
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw new BadRequestException('Der Passkey konnte nicht verifiziert werden.');
    }
    const info = verification.registrationInfo;
    await this.prisma.$transaction(async db => {
      await db.passkeyChallenge.delete({ where: { challengeHash } });
      await db.adminPasskey.upsert({
        where: { credentialId: info.credential.id },
        create: {
          credentialId: info.credential.id,
          userId: id,
          publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
          counter: info.credential.counter,
          transports: response.response.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
        },
        update: {
          publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
          counter: info.credential.counter,
          transports: response.response.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
        },
      });
    });
  }

  async passkeyLoginOptions() {
    await this.prisma.passkeyChallenge.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await this.limit('passkey:global', 100, 'Zu viele Passkey-Anmeldeversuche. Bitte in 15 Minuten erneut versuchen.');
    const config = readAuthConfig(process.env);
    const rpID = new URL(config.origin).hostname;
    const challenge = randomBytes(32).toString('base64url');
    await this.prisma.passkeyChallenge.create({
      data: { challengeHash: digest(challenge), expiresAt: new Date(Date.now() + 5 * 60 * 1000), purpose: 'authentication' },
    });
    const options = await generateAuthenticationOptions({
      rpID,
      challenge: Buffer.from(challenge, 'base64url'),
      userVerification: 'required',
    });
    return { challenge, options };
  }

  async passkeyLoginVerify(challenge: string, response: AuthenticationResponseJSON, previousToken: string | null) {
    const challengeHash = digest(challenge);
    const pending = await this.prisma.passkeyChallenge.findUnique({ where: { challengeHash } });
    if (!pending || pending.purpose !== 'authentication' || pending.expiresAt <= new Date()) {
      throw new UnauthorizedException('Die Passkey-Anmeldung ist abgelaufen.');
    }
    await this.limit(`passkey:${response.id}`, 10, 'Zu viele Versuche für diesen Passkey.');
    const passkey = await this.prisma.adminPasskey.findUnique({ where: { credentialId: response.id } });
    if (!passkey) throw new UnauthorizedException('Dieser Passkey ist nicht für ein Verwaltungskonto registriert.');
    const config = readAuthConfig(process.env);
    const rpID = new URL(config.origin).hostname;
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: config.origin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credentialId,
        publicKey: Buffer.from(passkey.publicKey, 'base64url'),
        counter: Number(passkey.counter),
        transports: passkey.transports as ('ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb')[],
      },
      requireUserVerification: true,
    });
    if (!verification.verified) throw new UnauthorizedException('Die Passkey-Anmeldung konnte nicht verifiziert werden.');
    const user = await this.prisma.adminUser.findUnique({ where: { id: passkey.userId } });
    if (!user) throw new UnauthorizedException('Das zugehörige Verwaltungskonto existiert nicht mehr.');
    return this.prisma.$transaction(async db => {
      await db.passkeyChallenge.delete({ where: { challengeHash } });
      await db.adminPasskey.update({
        where: { credentialId: passkey.credentialId },
        data: {
          counter: verification.authenticationInfo.newCounter,
          backedUp: verification.authenticationInfo.credentialBackedUp,
          lastUsedAt: new Date(),
        },
      });
      return { stage: 'complete' as const, ...(await this.createSession(db, {
        id: user.id, email: user.email, displayName: user.displayName,
      }, previousToken, 'passkey')) };
    });
  }

  async passkeys(id: string) {
    return this.prisma.adminPasskey.findMany({
      where: { userId: id },
      select: { credentialId: true, name: true, deviceType: true, backedUp: true, createdAt: true, lastUsedAt: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async deletePasskey(id: string, credentialId: string) {
    await this.prisma.adminPasskey.deleteMany({ where: { userId: id, credentialId } });
  }
}
