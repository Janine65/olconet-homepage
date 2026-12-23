import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationError, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService, type AdminUser, type LoginChallenge, type LoginComplete } from './auth.service';
import type { AdminPage } from './admin.routes';
import qrcode from 'qrcode-generator';
import { startAuthentication } from '@simplewebauthn/browser';

interface TurnstileApi {
  render(element: HTMLElement, options: {
    sitekey: string;
    action: string;
    callback: (token: string) => void;
    'expired-callback': () => void;
    'error-callback': () => void;
  }): string;
  reset(id: string): void;
  remove(id: string): void;
}

declare global {
  interface Window { turnstile?: TurnstileApi; }
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [FormsModule, RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.component.html',
})
export class AppComponent implements OnInit, OnDestroy {
  private page: AdminPage | null = null;
  private readonly router = inject(Router);
  readonly auth = inject(AuthService);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly stage = signal<'credentials' | 'email' | 'setup' | 'totp' | 'backup'>('credentials');
  readonly turnstileToken = signal('');
  readonly secret = signal('');
  readonly qrCodeUrl = signal('');
  readonly qrCodeError = signal('');
  readonly backupCodes = signal<string[]>([]);
  private widgetId?: string;
  private widgetElement?: HTMLElement;
  private challenge = '';
  private pendingUser?: AdminUser;
  private destroyed = false;
  email = '';
  password = '';
  code = '';

  @ViewChild('turnstileWidget')
  set turnstileWidget(ref: ElementRef<HTMLElement> | undefined) {
    if (!ref) {
      if (this.widgetId) window.turnstile?.remove(this.widgetId);
      this.widgetId = undefined;
      this.widgetElement = undefined;
      this.turnstileToken.set('');
      return;
    }
    this.widgetElement = ref.nativeElement;
    void this.initializeTurnstile(ref.nativeElement);
  }
  constructor() {
    this.router.events.pipe(takeUntilDestroyed()).subscribe(event => {
      if (event instanceof NavigationError) {
        this.error.set('Die Verwaltungsseite konnte nicht geladen werden. Bitte die Verbindung prüfen und die Seite neu laden.');
      }
    });
  }
  activate(page: unknown) {
    this.page = page && typeof page === 'object' && 'canLeave' in page && typeof page.canLeave === 'function'
      ? page as AdminPage : null;
    requestAnimationFrame(() => document.querySelector<HTMLElement>('main h1')?.focus());
  }

  async ngOnInit() {
    await this.restore();
  }

  ngOnDestroy() {
    this.destroyed = true;
    if (this.widgetId) window.turnstile?.remove(this.widgetId);
  }

  private async initializeTurnstile(element: HTMLElement) {
    try {
      const { siteKey } = await this.auth.request<{ siteKey: string }>('/api/auth/turnstile');
      if (!window.turnstile) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
          script.async = true;
          script.onload = () => resolve();
          script.onerror = () => reject(new Error('Sicherheitsprüfung konnte nicht geladen werden.'));
          document.head.appendChild(script);
        });
      }
      if (this.destroyed || this.widgetElement !== element) return;
      if (!window.turnstile) throw new Error('Sicherheitsprüfung ist nicht verfügbar.');
      this.widgetId = window.turnstile.render(element, {
        sitekey: siteKey, action: 'login',
        callback: token => this.turnstileToken.set(token),
        'expired-callback': () => this.turnstileToken.set(''),
        'error-callback': () => {
          this.turnstileToken.set('');
          this.error.set('Sicherheitsprüfung nicht verfügbar. Bitte Seite neu laden.');
        },
      });
    } catch (error) {
      if (!this.destroyed && this.widgetElement === element) this.showError(error);
    }
  }

  async restore() {
    this.loading.set(true);
    this.error.set('');
    try {
      await this.auth.restore();
    } catch (error) {
      this.showError(error);
    } finally {
      this.loading.set(false);
    }
  }

  async login() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.auth.login(this.email, this.password, this.turnstileToken());
      this.password = '';
      this.resetTurnstile();
      this.handleLoginResult(result);
    } catch (error) {
      this.password = '';
      this.resetTurnstile();
      this.showError(error);
    } finally {
      this.busy.set(false);
    }
  }

  async verify() {
    if (this.busy() || !this.code.trim()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.auth.verifyLogin(this.challenge, this.code.trim());
      this.code = '';
      this.handleLoginResult(result);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(false);
    }
  }

  async passkeyLogin() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const { challenge, options } = await this.auth.passkeyLoginOptions();
      const assertion = await startAuthentication({ optionsJSON: options });
      const result = await this.auth.passkeyLoginVerify(challenge, assertion);
      this.auth.activate(result.user);
    } catch (error) {
      if (error instanceof Error && error.name === 'NotAllowedError') {
        this.error.set('Die Passkey-Anmeldung wurde abgebrochen.');
      } else {
        this.showError(error);
      }
    } finally {
      this.busy.set(false);
    }
  }

  private handleLoginResult(result: LoginChallenge | LoginComplete) {
    this.qrCodeUrl.set('');
    this.qrCodeError.set('');
    if ('stage' in result) {
      this.challenge = result.challenge;
      this.stage.set(result.stage);
      this.secret.set(result.secret ?? '');
      if (result.stage === 'setup') {
        try {
          if (!result.uri) throw new Error('Missing authenticator URI');
          const qr = qrcode(0, 'M');
          qr.addData(result.uri);
          qr.make();
          this.qrCodeUrl.set(qr.createDataURL(4));
        } catch {
          this.qrCodeError.set('QR-Code konnte nicht erstellt werden. Bitte den Schlüssel manuell eingeben.');
        }
      }
    } else if (result.backupCodes?.length) {
      this.pendingUser = result.user;
      this.backupCodes.set(result.backupCodes);
      this.secret.set('');
      this.stage.set('backup');
    } else {
      this.stage.set('credentials');
      this.challenge = '';
      this.auth.activate(result.user);
    }
  }

  finishEnrolment() {
    if (!this.pendingUser) return;
    const user = this.pendingUser;
    this.pendingUser = undefined;
    this.backupCodes.set([]);
    this.secret.set('');
    this.qrCodeUrl.set('');
    this.qrCodeError.set('');
    this.challenge = '';
    this.stage.set('credentials');
    this.auth.activate(user);
  }

  restartLogin() {
    this.challenge = '';
    this.code = '';
    this.secret.set('');
    this.qrCodeUrl.set('');
    this.qrCodeError.set('');
    this.stage.set('credentials');
    this.resetTurnstile();
  }

  private resetTurnstile() {
    this.turnstileToken.set('');
    if (this.widgetId) window.turnstile?.reset(this.widgetId);
  }

  async logout() {
    if (this.busy()) return;
    if (this.page && !this.page.canLeave()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.auth.logout();
      this.page = null;
      await this.router.navigateByUrl('/uebersicht', { replaceUrl: true });
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(false);
    }
  }

  private showError(error: unknown) {
    this.error.set(error instanceof Error ? error.message : 'Ein unerwarteter Fehler ist aufgetreten.');
  }
}
