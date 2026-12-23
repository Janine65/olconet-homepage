import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import type { Request, Response, CookieOptions } from 'express';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { AuthService, SESSION_COOKIE, SESSION_SECONDS, sessionToken } from './auth.service.js';
import { AuthRequest } from './auth.guard.js';
import { readAuthConfig, readLoginTurnstileConfig } from './auth.config.js';
import { loginInput, mfaInput, passwordChangeInput, passkeyResponseInput } from './auth.input.js';
import { verifyTurnstile } from '../contact.service.js';
import { Public } from './public.js';

@Controller('api/auth')
export class AuthController {
  private readonly cookie: CookieOptions = {
    httpOnly: true,
    secure: readAuthConfig(process.env).secure,
    sameSite: 'strict',
    path: '/api',
  };

  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Public()
  @Get('turnstile')
  turnstile() {
    return { siteKey: readLoginTurnstileConfig(process.env).siteKey };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { email, password, turnstileToken } = loginInput(body);
    const settings = readLoginTurnstileConfig(process.env);
    await verifyTurnstile(turnstileToken, settings, fetch, { action: 'login', hostname: settings.hostname });
    const result = await this.auth.login(email, password, sessionToken(request.headers.cookie));
    if (result.stage !== 'complete') return result;
    response.cookie(SESSION_COOKIE, result.token, { ...this.cookie, maxAge: SESSION_SECONDS * 1000 });
    return { user: result.user };
  }

  @Public()
  @Post('verify')
  @HttpCode(200)
  async verify(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { challenge, code } = mfaInput(body);
    const result = await this.auth.verifyChallenge(challenge, code, sessionToken(request.headers.cookie));
    if (result.stage !== 'complete') return result;
    response.cookie(SESSION_COOKIE, result.token, { ...this.cookie, maxAge: SESSION_SECONDS * 1000 });
    return { user: result.user, backupCodes: result.backupCodes };
  }

  @Public()
  @Post('passkey/login/options')
  @HttpCode(200)
  passkeyLoginOptions() {
    return this.auth.passkeyLoginOptions();
  }

  @Public()
  @Post('passkey/login/verify')
  @HttpCode(200)
  async passkeyLoginVerify(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { challenge, response: assertion } = passkeyResponseInput(body);
    const result = await this.auth.passkeyLoginVerify(challenge, assertion as AuthenticationResponseJSON, sessionToken(request.headers.cookie));
    response.cookie(SESSION_COOKIE, result.token, { ...this.cookie, maxAge: SESSION_SECONDS * 1000 });
    return { user: result.user };
  }

  @Get('passkey/options')
  passkeyRegistrationOptions(@Req() request: AuthRequest) {
    if (!request.authUser) throw new UnauthorizedException('Bitte anmelden.');
    return this.auth.passkeyRegistrationOptions(request.authUser.id, sessionToken(request.headers.cookie));
  }

  @Post('passkey/register/verify')
  @HttpCode(204)
  async passkeyRegistrationVerify(@Body() body: unknown, @Req() request: AuthRequest) {
    if (!request.authUser) throw new UnauthorizedException('Bitte anmelden.');
    const { challenge, response: credential } = passkeyResponseInput(body);
    await this.auth.passkeyRegistrationVerify(request.authUser.id, sessionToken(request.headers.cookie), challenge, credential as RegistrationResponseJSON);
  }

  @Get('passkeys')
  passkeys(@Req() request: AuthRequest) {
    if (!request.authUser) throw new UnauthorizedException('Bitte anmelden.');
    return this.auth.passkeys(request.authUser.id);
  }

  @Post('passkey/delete')
  @HttpCode(204)
  async deletePasskey(@Body() body: unknown, @Req() request: AuthRequest) {
    if (!request.authUser) throw new UnauthorizedException('Bitte anmelden.');
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('credentialId' in body) ||
      typeof body.credentialId !== 'string' || !body.credentialId) {
      throw new BadRequestException('Ungültiger Passkey.');
    }
    await this.auth.deletePasskey(request.authUser.id, body.credentialId);
  }

  @Get('me')
  me(@Req() request: AuthRequest) {
    return { user: request.authUser };
  }

  @Post('password')
  @HttpCode(204)
  async changePassword(@Body() body: unknown, @Req() request: AuthRequest, @Res({ passthrough: true }) response: Response) {
    if (!request.authUser) throw new UnauthorizedException('Bitte anmelden.');
    const { currentPassword, newPassword } = passwordChangeInput(body);
    await this.auth.changePassword(request.authUser.id, sessionToken(request.headers.cookie), currentPassword, newPassword);
    response.clearCookie(SESSION_COOKIE, this.cookie);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    await this.auth.logout(sessionToken(request.headers.cookie));
    response.clearCookie(SESSION_COOKIE, this.cookie);
  }
}
