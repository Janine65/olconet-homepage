import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { startRegistration } from '@simplewebauthn/browser';
import { AuthService, type PasskeyInfo } from './auth.service';

@Component({
  standalone: true,
  imports: [FormsModule, DatePipe],
  template: `
    <section class="login">
      <h1 tabindex="-1">Konto</h1>
      @if (auth.user(); as user) {
        <p>{{ user.displayName }} ({{ user.email }})</p>
      }
      <h2>Passwort ändern</h2>
      <p>Das neue Passwort muss mindestens 12 Zeichen enthalten. Nach der Änderung werden alle Sitzungen dieses Kontos beendet.</p>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      <form #form="ngForm" (ngSubmit)="changePassword()">
        <label for="current-password">Aktuelles Passwort</label>
        <input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required maxlength="128" [(ngModel)]="currentPassword" [disabled]="busy()">
        <label for="new-password">Neues Passwort</label>
        <input id="new-password" name="newPassword" type="password" autocomplete="new-password" required minlength="12" maxlength="128" [(ngModel)]="newPassword" [disabled]="busy()">
        <label for="confirm-password">Neues Passwort wiederholen</label>
        <input id="confirm-password" name="confirmation" type="password" autocomplete="new-password" required maxlength="128" [(ngModel)]="confirmation" [disabled]="busy()">
        <button type="submit" [disabled]="busy() || form.invalid">{{ busy() ? 'Passwort wird geändert ...' : 'Passwort ändern' }}</button>
      </form>
      <h2>Passkeys</h2>
      <p>Passkeys ermöglichen eine Anmeldung mit Geräteerkennung, Fingerabdruck oder PIN.</p>
      @if (passkeyError()) {
        <p class="error" role="alert">{{ passkeyError() }}</p>
      }
      @if (passkeys().length) {
        <ul class="passkey-list">
          @for (passkey of passkeys(); track passkey.credentialId) {
            <li>
              <span><strong>{{ passkey.name }}</strong><br>
                {{ passkey.deviceType === 'multiDevice' ? 'Synchronisierter Passkey' : 'Gerätegebundener Passkey' }}
                @if (passkey.lastUsedAt) { · zuletzt verwendet {{ passkey.lastUsedAt | date:'short' }} }
              </span>
              <button type="button" class="secondary" [disabled]="passkeyBusy()" (click)="deletePasskey(passkey)">Entfernen</button>
            </li>
          }
        </ul>
      } @else {
        <p>Noch kein Passkey registriert.</p>
      }
      <button type="button" [disabled]="passkeyBusy()" (click)="registerPasskey()">
        {{ passkeyBusy() ? 'Passkey wird eingerichtet ...' : 'Passkey hinzufügen' }}
      </button>
    </section>
  `,
})
export class AccountComponent implements OnInit {
  readonly auth = inject(AuthService);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly passkeyBusy = signal(false);
  readonly passkeyError = signal('');
  readonly passkeys = signal<PasskeyInfo[]>([]);
  currentPassword = '';
  newPassword = '';
  confirmation = '';

  ngOnInit() {
    void this.loadPasskeys();
  }

  async loadPasskeys() {
    try {
      this.passkeys.set(await this.auth.passkeys());
    } catch (error) {
      this.passkeyError.set(error instanceof Error ? error.message : 'Passkeys konnten nicht geladen werden.');
    }
  }

  async registerPasskey() {
    if (this.passkeyBusy()) return;
    this.passkeyBusy.set(true);
    this.passkeyError.set('');
    try {
      const { challenge, options } = await this.auth.passkeyRegistrationOptions();
      const response = await startRegistration({ optionsJSON: options });
      await this.auth.passkeyRegistrationVerify(challenge, response);
      await this.loadPasskeys();
    } catch (error) {
      if (error instanceof Error && error.name === 'NotAllowedError') {
        this.passkeyError.set('Die Passkey-Einrichtung wurde abgebrochen.');
      } else {
        this.passkeyError.set(error instanceof Error ? error.message : 'Der Passkey konnte nicht eingerichtet werden.');
      }
    } finally {
      this.passkeyBusy.set(false);
    }
  }

  async deletePasskey(passkey: PasskeyInfo) {
    if (this.passkeyBusy()) return;
    this.passkeyBusy.set(true);
    this.passkeyError.set('');
    try {
      await this.auth.deletePasskey(passkey.credentialId);
      await this.loadPasskeys();
    } catch (error) {
      this.passkeyError.set(error instanceof Error ? error.message : 'Der Passkey konnte nicht entfernt werden.');
    } finally {
      this.passkeyBusy.set(false);
    }
  }

  async changePassword() {
    if (this.busy()) return;
    if (this.newPassword !== this.confirmation) {
      this.error.set('Die neuen Passwörter stimmen nicht überein.');
      return;
    }
    this.error.set('');
    this.busy.set(true);
    try {
      await this.auth.changePassword(this.currentPassword, this.newPassword);
      this.newPassword = this.confirmation = '';
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Das Passwort konnte nicht geändert werden.');
    } finally {
      this.currentPassword = '';
      this.busy.set(false);
    }
  }
}
