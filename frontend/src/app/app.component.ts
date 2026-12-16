import { NgClass, NgFor, NgIf } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  OnDestroy,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom, Subscription } from 'rxjs';

import { Agent, AuthSession, Command, CommandStatus, Conversation, FabricEvent } from './models';
import { NotificationsPanelComponent } from './notifications-panel.component';

import { AgentService } from './services/agent.service';
import { AuthService, MfaSetup } from './services/auth.service';
import { CommandService } from './services/command.service';
import { ConversationService } from './services/conversation.service';
import { MessageService } from './services/message.service';
import { conversationTitle, entriesFromMessages } from './chat/conversations';
import { EventStreamService } from './services/event-stream.service';
import { RuntimeErrorService } from './services/runtime-error.service';
import { routeChatLine } from './chat/chat-input';
import { Folder, childDirectories, parentPath } from './chat/folders';
import {
  CHAT_LOG_STORAGE_KEY,
  ChatEntry,
  appendText,
  capLog,
  interruptStale,
  loadLog,
  newEntryId,
  openPermission,
  readActivity,
  setActivity,
  updateEntry,
} from './chat/chat-log';
import { ChatViewComponent } from './chat/chat-view.component';
import {
  CLAUDE_PERMISSION_MODES,
  DEFAULT_CLAUDE_PERMISSION_MODE,
  explainClaudeFailure,
} from './claude-settings';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { LanguageSwitcherComponent } from './i18n/language-switcher.component';
import { ThemeService } from './theme.service';

/** Sign-in screens: password, then the mandatory second factor. */
type LoginStep = 'password' | 'verify' | 'setup' | 'codes';

const FINAL_COMMAND_STATUSES = new Set<CommandStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
]);
const TERMINAL_HISTORY_STORAGE_KEY = 'fabric.terminal.history';
const TERMINAL_STATE_STORAGE_KEY = 'fabric.terminal.state';
const TERMINAL_HISTORY_LIMIT = 200;
/** Set once the « PC hors ligne » help popped up by itself, until the PC is back. */
const AGENT_HELP_SHOWN_KEY = 'fabric.agentHelpShown';
/** Starts the agent's scheduled task (agent/README.md). Same in every language. */
export const AGENT_RESTART_COMMAND = 'Start-ScheduledTask -TaskName "Fabric agent"';
/** Updates the agent, run from the Fabric folder (agent/README.md, « Mise à jour »). */
export const AGENT_UPDATE_COMMAND = [
  'git pull',
  String.raw`agent\.venv\Scripts\pip install -e agent`,
  'Stop-ScheduledTask -TaskName "Fabric agent"',
  'Start-ScheduledTask -TaskName "Fabric agent"',
].join('\n');

const CLAUDE_PROVIDER = 'claude_code_local';
const POWERSHELL_PROVIDER = 'windows_powershell';
// Key of the permission mode in the persisted terminal state. Renamed when the
// default became `bypassPermissions`: the old key held the previous default
// (`default`), written on every save, so it is not a choice to carry over.
const CLAUDE_PERMISSION_MODE_STATE_KEY = 'claudePermissionModeChoice';

interface PendingPermission {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

@Component({
  selector: 'fabric-root',
  standalone: true,
  imports: [ChatViewComponent, FormsModule, NgClass, NgFor, NgIf, NotificationsPanelComponent, TranslocoPipe, LanguageSwitcherComponent],
  template: `
    <div class="shell" [class.shell--app]="session() !== null">
      <ng-container *ngIf="session(); else loginView">
        <header class="topbar">
          <div class="brand">
            <h1>{{ 'app.title' | transloco }}</h1>
            <div class="status-row">
              <button
                type="button"
                class="status-button"
                [title]="'agentHelp.open' | transloco"
                [attr.aria-label]="('status.' + selectedAgentStatus() | transloco) + ' — ' + ('agentHelp.open' | transloco)"
                (click)="openAgentHelp()"
              >
                <span class="status-dot" [ngClass]="selectedAgentStatus()"></span>
                <span class="status-text">{{ 'status.' + selectedAgentStatus() | transloco }}</span>
                <span class="status-help" *ngIf="agentOffline()" aria-hidden="true">?</span>
              </button>
              <span class="separator" *ngIf="powerShellSessionId()">·</span>
              <span class="status-text" *ngIf="powerShellSessionId()">{{ 'status.sessionOpen' | transloco }}</span>
              <span class="separator" *ngIf="activeCommandId()">·</span>
              <span class="status-text" *ngIf="activeCommandId()">{{ 'status.running' | transloco }}</span>
            </div>
            <button
              type="button"
              class="secondary-button controls-toggle"
              [attr.aria-expanded]="showControls()"
              [title]="'tips.settings' | transloco"
              (click)="showControls.set(!showControls())"
            >
              {{ (showControls() ? 'toolbar.hideSettings' : 'toolbar.settings') | transloco }}
            </button>
          </div>

          <div class="controls" [class.controls--open]="showControls()">
            <select
              *ngIf="agents().length > 1"
              [ngModel]="selectedAgentId()"
              (ngModelChange)="selectAgentById($event)"
              [disabled]="controlsLocked()"
              [title]="'tips.agent' | transloco"
              [attr.aria-label]="'toolbar.agent' | transloco"
            >
              <option *ngFor="let agent of agents()" [ngValue]="agent.id">{{ agent.name }}</option>
            </select>
            <input
              [ngModel]="workingDirectory()"
              (ngModelChange)="workingDirectory.set($event)"
              [placeholder]="'toolbar.workingDirectoryPlaceholder' | transloco"
              [attr.aria-label]="'toolbar.workingDirectoryPlaceholder' | transloco"
              [title]="'tips.workingDirectory' | transloco"
              [disabled]="controlsLocked()"
            />
            <button
              type="button"
              class="secondary-button"
              [disabled]="controlsLocked() || selectedAgent() === null || selectedAgentStatus() === 'offline'"
              [title]="'tips.browse' | transloco"
              (click)="openFolderPicker()"
            >
              {{ 'toolbar.browse' | transloco }}
            </button>
            <select
              [ngModel]="claudePermissionMode()"
              (ngModelChange)="claudePermissionMode.set($event)"
              [disabled]="controlsLocked()"
              [title]="'tips.permissionMode' | transloco"
              [attr.aria-label]="'toolbar.permissionMode' | transloco"
            >
              <option *ngFor="let mode of permissionModes" [ngValue]="mode" [title]="mode">{{ 'mode.' + mode | transloco }}</option>
            </select>
            <button
              type="button"
              class="secondary-button"
              [disabled]="controlsLocked() || selectedAgent() === null"
              [title]="'tips.history' | transloco"
              (click)="openHistory()"
            >
              {{ 'toolbar.history' | transloco }}
            </button>
            <button
              type="button"
              [disabled]="controlsLocked() || (entries().length === 0 && conversationId() === null)"
              [title]="'tips.newConversation' | transloco"
              (click)="newConversation()"
            >
              {{ 'toolbar.newConversation' | transloco }}
            </button>
            <button
              type="button"
              class="secondary-button"
              *ngIf="powerShellSessionId()"
              [disabled]="controlsLocked()"
              [title]="'tips.closePowerShell' | transloco"
              (click)="closeSession()"
            >
              {{ 'toolbar.closePowerShell' | transloco }}
            </button>
            <button
              type="button"
              class="secondary-button"
              [title]="'tips.notifications' | transloco"
              (click)="showNotifications.set(true)"
            >
              {{ 'toolbar.notifications' | transloco }}
            </button>
            <button
              type="button"
              class="secondary-button theme-toggle"
              [title]="themeToggleLabel() | transloco"
              [attr.aria-label]="themeToggleLabel() | transloco"
              (click)="theme.toggle()"
            ><span aria-hidden="true">{{ theme.theme() === 'dark' ? '☀' : '☾' }}</span></button>
            <app-language-switcher />
            <button type="button" class="secondary-button" [title]="'tips.signOut' | transloco" (click)="logout()">{{ 'toolbar.signOut' | transloco }}</button>
          </div>
        </header>

        <main class="chat-shell">
          <fabric-chat-view
            [entries]="entries()"
            [busy]="activeCommandId() !== null || pendingAction()"
            [canStop]="activeCommandId() !== null"
            [disabled]="selectedAgent() === null"
            [deciding]="decidingPermission()"
            [history]="history()"
            (send)="onSend($event)"
            (decide)="decidePermission($event.requestId, $event.allowed, $event.reason)"
            (cancel)="cancelActiveCommand()"
          />
        </main>

        <section
          class="folder-picker"
          *ngIf="historyPanel() as panel"
          role="dialog"
          [attr.aria-label]="'history.title' | transloco"
        >
          <header class="folder-picker__head">
            <strong>{{ 'history.title' | transloco }}</strong>
          </header>
          <div class="folder-picker__list">
            <p class="folder-picker__note" *ngIf="panel.loading">{{ 'history.loading' | transloco }}</p>
            <p class="folder-picker__error" *ngIf="panel.error">{{ panel.error }}</p>
            <p class="folder-picker__note" *ngIf="!panel.loading && !panel.error && panel.items.length === 0">
              {{ 'history.empty' | transloco }}
            </p>
            <div class="history-row" *ngFor="let item of panel.items">
              <button
                type="button"
                class="folder-picker__item history-row__open"
                [class.history-row__open--current]="item.id === conversationId()"
                [disabled]="panel.loading"
                (click)="openConversation(item)"
              >
                <span class="history-row__title">{{ item.title }}</span>
                <span class="history-row__date">{{ formatDate(item.updated_at) }}</span>
              </button>
              <button
                type="button"
                class="history-row__delete"
                [disabled]="panel.loading"
                [title]="'history.delete' | transloco"
                [attr.aria-label]="'history.delete' | transloco"
                (click)="deleteConversation(item)"
              >✕</button>
            </div>
          </div>
          <footer class="folder-picker__actions">
            <span class="history-note">{{ 'history.note' | transloco }}</span>
            <button type="button" class="secondary-button" (click)="historyPanel.set(null)">
              {{ 'folders.close' | transloco }}
            </button>
          </footer>
        </section>

        <div class="agent-help-scrim" *ngIf="agentHelpOpen()" (click)="closeAgentHelp()"></div>
        <section
          class="folder-picker agent-help"
          *ngIf="agentHelpOpen()"
          role="dialog"
          aria-labelledby="agent-help-title"
        >
          <header class="folder-picker__head">
            <strong id="agent-help-title">
              {{ (agents().length === 0 ? 'agentHelp.titleNoAgent' : 'agentHelp.title') | transloco }}
            </strong>
            <span class="agent-help__state">
              <span class="status-dot" [ngClass]="selectedAgentStatus()"></span>
              {{ 'agentHelp.now' | transloco }} {{ 'status.' + selectedAgentStatus() | transloco }}
            </span>
          </header>
          <div class="folder-picker__list agent-help__body">
            <p *ngIf="agents().length === 0">{{ 'agentHelp.noAgent' | transloco }}</p>
            <p>{{ 'agentHelp.what' | transloco }}</p>
            <p>{{ 'agentHelp.auto' | transloco }}</p>
            <h3>{{ 'agentHelp.restartTitle' | transloco }}</h3>
            <ol>
              <li>{{ 'agentHelp.restart1' | transloco }}</li>
              <li>
                {{ 'agentHelp.restart2' | transloco }}
                <span class="agent-help__command">
                  <code>{{ restartCommand }}</code>
                  <button type="button" class="secondary-button" (click)="copyAgentCommand('restart', restartCommand)">
                    {{ (agentHelpCopied() === 'restart' ? 'chat.copied' : 'chat.copy') | transloco }}
                  </button>
                </span>
              </li>
              <li>{{ 'agentHelp.restart3' | transloco }}</li>
            </ol>
            <h3>{{ 'agentHelp.stillTitle' | transloco }}</h3>
            <ul>
              <li>{{ 'agentHelp.still1' | transloco }}</li>
              <li>
                {{ 'agentHelp.still2' | transloco }}
                <span class="agent-help__command">
                  <code>{{ updateCommand }}</code>
                  <button type="button" class="secondary-button" (click)="copyAgentCommand('update', updateCommand)">
                    {{ (agentHelpCopied() === 'update' ? 'chat.copied' : 'chat.copy') | transloco }}
                  </button>
                </span>
              </li>
            </ul>
          </div>
          <footer class="folder-picker__actions">
            <button type="button" (click)="closeAgentHelp()">{{ 'agentHelp.close' | transloco }}</button>
          </footer>
        </section>

        <section
          class="folder-picker"
          *ngIf="folderPicker() as picker"
          role="dialog"
          [attr.aria-label]="'folders.title' | transloco"
        >
          <header class="folder-picker__head">
            <strong>{{ 'folders.title' | transloco }}</strong>
            <code class="folder-picker__path">{{ picker.path || '…' }}</code>
          </header>
          <div class="folder-picker__list">
            <button
              type="button"
              class="folder-picker__item"
              [disabled]="picker.loading || !picker.path"
              (click)="browseFolder(parentOf(picker.path))"
            >⬆ {{ 'folders.up' | transloco }}</button>
            <p class="folder-picker__note" *ngIf="picker.loading">{{ 'folders.loading' | transloco }}</p>
            <p class="folder-picker__error" *ngIf="picker.error">{{ picker.error }}</p>
            <p class="folder-picker__note" *ngIf="!picker.loading && !picker.error && picker.folders.length === 0">
              {{ 'folders.empty' | transloco }}
            </p>
            <ng-container *ngIf="!picker.loading">
              <button
                type="button"
                class="folder-picker__item"
                *ngFor="let folder of picker.folders"
                (click)="browseFolder(folder.path)"
              >📁 {{ folder.name }}</button>
            </ng-container>
          </div>
          <footer class="folder-picker__actions">
            <button type="button" class="secondary-button" (click)="folderPicker.set(null)">
              {{ 'folders.close' | transloco }}
            </button>
            <button type="button" [disabled]="picker.loading || !picker.path" (click)="chooseFolder(picker.path)">
              {{ 'folders.choose' | transloco }}
            </button>
          </footer>
        </section>

        <fabric-notifications-panel
          *ngIf="showNotifications()"
          (close)="showNotifications.set(false)"
        />

        <section class="runtime-error" *ngIf="displayError() as errorMessage">
          <pre>{{ errorMessage }}</pre>
        </section>
      </ng-container>

      <ng-template #loginView>
        <div class="login-shell">
          <button
            type="button"
            class="secondary-button theme-toggle login-theme-toggle"
            [title]="themeToggleLabel() | transloco"
            [attr.aria-label]="themeToggleLabel() | transloco"
            (click)="theme.toggle()"
          ><span aria-hidden="true">{{ theme.theme() === 'dark' ? '☀' : '☾' }}</span></button>
          <section class="login-panel">
            <form *ngIf="loginStep() === 'password'" (ngSubmit)="submitLogin()">
              <h2>{{ 'login.signIn' | transloco }}</h2>
              <input
                name="username"
                [ngModel]="loginUsername()"
                (ngModelChange)="loginUsername.set($event)"
                autocomplete="username"
                [placeholder]="'login.username' | transloco"
              />
              <div class="password-field">
                <input
                  [type]="showPassword() ? 'text' : 'password'"
                  name="password"
                  [ngModel]="loginPassword()"
                  (ngModelChange)="loginPassword.set($event)"
                  autocomplete="current-password"
                  [placeholder]="'login.password' | transloco"
                />
                <button
                  type="button"
                  class="password-toggle"
                  (click)="showPassword.set(!showPassword())"
                  [attr.aria-pressed]="showPassword()"
                  [attr.aria-label]="(showPassword() ? 'login.hidePassword' : 'login.showPassword') | transloco"
                  [title]="(showPassword() ? 'login.hidePassword' : 'login.showPassword') | transloco"
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
                    <circle cx="12" cy="12" r="3" />
                    <line *ngIf="showPassword()" x1="3" y1="3" x2="21" y2="21" />
                  </svg>
                </button>
              </div>
              <button type="submit">{{ 'login.signIn' | transloco }}</button>
              <div class="login-error" *ngIf="loginError()">{{ loginError() }}</div>
              <div class="login-error" *ngIf="loginErrorKey()">{{ loginErrorKey() | transloco }}</div>
            </form>

            <!-- Second factor: TOTP code, or a one-time recovery code. -->
            <form *ngIf="loginStep() === 'verify'" (ngSubmit)="submitMfaCode()">
              <h2>{{ 'login.mfa.title' | transloco }}</h2>
              <p class="login-hint">
                {{ (useRecoveryCode() ? 'login.mfa.recoveryHint' : 'login.mfa.codeHint') | transloco }}
              </p>
              <input
                *ngIf="!useRecoveryCode()"
                name="mfaCode"
                class="mfa-code"
                [ngModel]="mfaCode()"
                (ngModelChange)="mfaCode.set($event)"
                autocomplete="one-time-code"
                inputmode="numeric"
                pattern="[0-9]*"
                maxlength="6"
                [placeholder]="'login.mfa.codePlaceholder' | transloco"
              />
              <input
                *ngIf="useRecoveryCode()"
                name="recoveryCode"
                class="mfa-code"
                [ngModel]="mfaCode()"
                (ngModelChange)="mfaCode.set($event)"
                autocomplete="off"
                autocapitalize="characters"
                spellcheck="false"
                maxlength="11"
                [placeholder]="'login.mfa.recoveryPlaceholder' | transloco"
              />
              <button type="submit" [disabled]="mfaBusy()">{{ 'login.mfa.verify' | transloco }}</button>
              <button type="button" class="link-button" (click)="toggleRecoveryCode()">
                {{ (useRecoveryCode() ? 'login.mfa.useAuthenticator' : 'login.mfa.useRecoveryCode') | transloco }}
              </button>
              <button type="button" class="link-button" (click)="backToPassword()">
                {{ 'login.mfa.back' | transloco }}
              </button>
              <div class="login-error" *ngIf="loginErrorKey()">{{ loginErrorKey() | transloco }}</div>
            </form>

            <!-- First sign-in: enrol an authenticator app (MFA is mandatory). -->
            <form *ngIf="loginStep() === 'setup'" (ngSubmit)="submitMfaSetup()">
              <h2>{{ 'login.mfa.setupTitle' | transloco }}</h2>
              <p class="login-hint">{{ 'login.mfa.setupHint' | transloco }}</p>
              <ng-container *ngIf="mfaSetup() as setup; else setupLoading">
                <img class="mfa-qr" [src]="setup.qrSvg" [alt]="'login.mfa.qrAlt' | transloco" width="200" height="200" />
                <p class="login-hint">{{ 'login.mfa.manualEntry' | transloco }}</p>
                <code class="mfa-secret">{{ groupSecret(setup.secret) }}</code>
              </ng-container>
              <ng-template #setupLoading>
                <p class="login-hint">{{ 'login.mfa.loading' | transloco }}</p>
              </ng-template>
              <input
                name="setupCode"
                class="mfa-code"
                [ngModel]="mfaCode()"
                (ngModelChange)="mfaCode.set($event)"
                autocomplete="one-time-code"
                inputmode="numeric"
                pattern="[0-9]*"
                maxlength="6"
                [placeholder]="'login.mfa.codePlaceholder' | transloco"
              />
              <button type="submit" [disabled]="mfaBusy() || mfaSetup() === null">
                {{ 'login.mfa.activate' | transloco }}
              </button>
              <button type="button" class="link-button" (click)="backToPassword()">
                {{ 'login.mfa.back' | transloco }}
              </button>
              <div class="login-error" *ngIf="loginErrorKey()">{{ loginErrorKey() | transloco }}</div>
            </form>

            <!-- Recovery codes: shown once, right after enrolment. -->
            <div *ngIf="loginStep() === 'codes'" class="mfa-codes-step">
              <h2>{{ 'login.mfa.codesTitle' | transloco }}</h2>
              <p class="login-hint">{{ 'login.mfa.codesHint' | transloco }}</p>
              <ul class="recovery-codes">
                <li *ngFor="let code of recoveryCodes()"><code>{{ code }}</code></li>
              </ul>
              <button type="button" class="secondary-button" (click)="copyRecoveryCodes()">
                {{ (codesCopied() ? 'login.mfa.copied' : 'login.mfa.copy') | transloco }}
              </button>
              <button type="button" (click)="finishEnrolment()">{{ 'login.mfa.saved' | transloco }}</button>
              <div class="login-error" *ngIf="loginErrorKey()">{{ loginErrorKey() | transloco }}</div>
            </div>
          </section>
        </div>
      </ng-template>
    </div>
  `,
  styles: [`
    .shell {
      min-height: 100vh;
      background: var(--bg-deep);
      color: var(--text-soft);
      /* Installed app on a notched phone (viewport-fit=cover in index.html): keep
         clear of the notch in landscape. 0 everywhere else. The home bar is the
         message box's (chat-view) or the sign-in screen's (.login-shell). */
      padding-left: env(safe-area-inset-left);
      padding-right: env(safe-area-inset-right);
    }

    .topbar {
      min-height: 76px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      background: var(--bg);
    }

    .brand,
    .controls,
    .status-row,
    .login-panel form {
      display: flex;
      gap: 12px;
      align-items: center;
    }

    .brand {
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
    }

    h1,
    h2,
    pre {
      margin: 0;
    }

    h1 {
      font-size: 18px;
      font-weight: 600;
    }

    .status-row {
      color: var(--muted);
      font-size: 13px;
      white-space: nowrap;
    }

    .status-dot {
      width: 9px;
      height: 9px;
      border-radius: 999px;
      background: var(--dot-idle);
      display: inline-block;
    }

    .status-dot.online,
    .status-dot.busy {
      background: var(--dot-ok);
    }

    .status-dot.connecting {
      background: var(--dot-warn);
    }

    .status-dot.error,
    .status-dot.offline,
    .status-dot.disabled {
      background: var(--dot-bad);
    }

    .separator {
      color: var(--faint);
    }

    /* The status is a button: it opens the « PC hors ligne » help. */
    .status-row .status-button {
      height: auto;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 2px 6px;
      margin-left: -6px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font-size: 13px;
    }

    .status-row .status-button:hover,
    .status-row .status-button:focus-visible {
      border-color: var(--border-strong);
      color: var(--text-strong);
    }

    .status-help {
      display: inline-grid;
      place-items: center;
      width: 16px;
      height: 16px;
      border-radius: 999px;
      background: var(--dot-bad);
      color: #ffffff;
      font-size: 11px;
      font-weight: 700;
    }

    .theme-toggle {
      width: 40px;
      padding: 0;
      font-size: 18px;
      line-height: 1;
    }

    .login-theme-toggle {
      position: fixed;
      top: 14px;
      right: 14px;
    }

    .agent-help-scrim {
      position: fixed;
      inset: 0;
      z-index: 899;
      background: var(--scrim);
    }

    .folder-picker.agent-help {
      width: min(calc(100vw - 24px), 560px);
      max-height: min(86dvh, 720px);
    }

    .agent-help__state {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      color: var(--muted);
    }

    .folder-picker .agent-help__body {
      padding: 4px 16px 12px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--text-soft);
    }

    .agent-help__body p {
      margin: 8px 0 0;
    }

    .agent-help__body h3 {
      margin: 14px 0 4px;
      font-size: 14px;
      font-weight: 600;
      color: var(--text-strong);
    }

    .agent-help__body ol,
    .agent-help__body ul {
      margin: 0;
      padding-left: 20px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .agent-help__command {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 6px;
    }

    .agent-help__command code {
      flex: 1;
      min-width: 0;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--code-bg);
      font-family: Consolas, "Courier New", monospace;
      font-size: 12.5px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .agent-help__command button {
      flex: none;
      height: 34px;
    }

    .controls {
      flex-wrap: wrap;
      justify-content: flex-end;
    }

    select,
    input,
    button {
      height: 40px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: inherit;
      padding: 0 12px;
      font: inherit;
    }

    input {
      width: min(300px, 24vw);
    }

    button {
      cursor: pointer;
      background: var(--accent);
      border-color: var(--accent-border);
      color: var(--on-accent);
    }

    button:disabled {
      opacity: 0.55;
      cursor: default;
    }

    .secondary-button {
      background: var(--surface-2);
      border-color: var(--border-2);
      color: var(--on-secondary);
    }

    /* Signed in: the page never scrolls, the conversation does (input stays in view). */
    .shell--app {
      height: 100dvh;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .shell--app .topbar {
      flex: none;
    }

    .chat-shell {
      flex: 1;
      min-height: 0;
    }

    .folder-picker {
      position: fixed;
      z-index: 900;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: min(calc(100vw - 24px), 460px);
      max-height: min(70dvh, 560px);
      display: flex;
      flex-direction: column;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 10px;
      box-shadow: 0 12px 32px var(--shadow);
    }

    .folder-picker__head {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
    }

    .folder-picker__path {
      font-family: Consolas, "Courier New", monospace;
      font-size: 12.5px;
      color: var(--link);
      overflow-wrap: anywhere;
    }

    .folder-picker__list {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 6px;
      display: flex;
      flex-direction: column;
    }

    .folder-picker .folder-picker__item {
      height: auto;
      min-height: 40px;
      text-align: left;
      background: transparent;
      border: none;
      border-radius: 6px;
      color: var(--text-strong);
      overflow-wrap: anywhere;
    }

    .folder-picker .folder-picker__item:hover:not(:disabled) {
      background: var(--surface-2);
    }

    .folder-picker__note,
    .folder-picker__error {
      margin: 8px 10px;
      font-size: 13px;
      color: var(--muted-2);
    }

    .folder-picker__error {
      color: var(--danger-text);
      white-space: pre-wrap;
    }

    .history-row {
      display: flex;
      align-items: stretch;
      gap: 4px;
    }

    .folder-picker .history-row__open {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      padding: 8px 10px;
    }

    .folder-picker .history-row__open--current {
      background: var(--selected);
    }

    .history-row__title {
      font-size: 14px;
    }

    .history-row__date {
      font-size: 12px;
      color: var(--muted-2);
    }

    .history-row__delete {
      height: auto;
      width: 40px;
      padding: 0;
      background: transparent;
      border: none;
      color: var(--muted-2);
    }

    .history-row__delete:hover:not(:disabled) {
      color: var(--danger-text);
      background: var(--surface-2);
    }

    .history-note {
      flex: 1;
      align-self: center;
      font-size: 12px;
      color: var(--muted-2);
    }

    .folder-picker__actions {
      display: flex;
      justify-content: flex-end;
      gap: 10px;
      padding: 10px 14px;
      border-top: 1px solid var(--border);
    }

    .runtime-error {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 1000;
      width: min(calc(100vw - 32px), 760px);
      background: var(--danger-bg);
      border: 1px solid var(--danger-border);
      color: var(--danger-on);
      border-radius: 8px;
      padding: 12px;
    }

    .runtime-error pre {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: Consolas, "Courier New", monospace;
      font-size: 12px;
    }

    .login-shell {
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 64px 12px calc(12px + env(safe-area-inset-bottom));
      background: var(--bg-deep);
    }

    .login-panel {
      width: min(100%, 380px);
      padding: 24px;
      border-radius: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
    }

    .login-panel form,
    .login-panel .mfa-codes-step {
      flex-direction: column;
      align-items: stretch;
    }

    .login-panel .mfa-codes-step {
      display: flex;
      gap: 12px;
    }

    .login-hint {
      margin: 0;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.4;
    }

    .login-panel .mfa-code {
      letter-spacing: 0.2em;
      text-align: center;
      font-family: Consolas, "Courier New", monospace;
    }

    .mfa-qr {
      align-self: center;
      width: 200px;
      height: 200px;
      padding: 8px;
      border-radius: 8px;
      background: #ffffff;
    }

    .mfa-secret {
      display: block;
      padding: 8px;
      border-radius: 6px;
      background: var(--surface);
      font-family: Consolas, "Courier New", monospace;
      font-size: 13px;
      text-align: center;
      overflow-wrap: anywhere;
      user-select: all;
    }

    .recovery-codes {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 6px;
      font-family: Consolas, "Courier New", monospace;
      font-size: 14px;
      text-align: center;
    }

    .login-panel .link-button {
      height: auto;
      padding: 4px 0;
      background: transparent;
      border: none;
      color: var(--link);
      font-size: 13px;
    }

    .login-panel .link-button:hover,
    .login-panel .link-button:focus-visible {
      text-decoration: underline;
    }

    .login-panel input,
    .login-panel button {
      width: 100%;
    }

    .password-field {
      position: relative;
    }

    .password-field input {
      padding-right: 40px;
      box-sizing: border-box;
    }

    .login-panel .password-toggle {
      position: absolute;
      top: 50%;
      right: 6px;
      transform: translateY(-50%);
      width: 30px;
      height: 30px;
      padding: 0;
      display: grid;
      place-items: center;
      background: transparent;
      border: none;
      color: var(--muted);
      cursor: pointer;
    }

    .login-panel .password-toggle:hover,
    .login-panel .password-toggle:focus-visible {
      color: var(--text-strong);
    }

    .login-error {
      color: var(--danger-text);
      font-size: 13px;
    }

    .controls-toggle {
      display: none;
    }

    @media (max-width: 960px) {
      .topbar {
        height: auto;
        padding: 10px 14px;
        align-items: stretch;
        flex-direction: column;
        gap: 10px;
      }

      .brand {
        flex-direction: row;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 12px;
      }

      .controls-toggle {
        display: inline-block;
        margin-left: auto;
      }

      .controls {
        display: none;
        width: 100%;
        justify-content: flex-start;
      }

      .controls--open {
        display: flex;
      }

      input {
        width: 100%;
      }

      /* Touch targets of at least 44 px: Fabric is often answered from a phone. */
      select,
      input,
      button {
        height: 44px;
      }

      .theme-toggle {
        width: 44px;
      }

      .status-row .status-button {
        min-height: 44px;
      }

      .folder-picker .folder-picker__item {
        min-height: 44px;
      }

      .history-row__delete {
        width: 44px;
      }

      .agent-help__command button {
        height: 44px;
      }

      .login-panel .link-button {
        min-height: 44px;
      }

      .password-field input {
        padding-right: 50px;
      }

      .login-panel .password-toggle {
        width: 44px;
        height: 44px;
        right: 0;
      }
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppComponent implements OnDestroy {
  private readonly authService = inject(AuthService);
  private readonly agentService = inject(AgentService);
  private readonly commandService = inject(CommandService);
  private readonly conversationService = inject(ConversationService);
  private readonly messageService = inject(MessageService);
  private readonly transloco = inject(TranslocoService);
  private readonly eventStreamService = inject(EventStreamService);
  private readonly runtimeErrorService = inject(RuntimeErrorService);
  protected readonly theme = inject(ThemeService);
  private readonly chatView = viewChild(ChatViewComponent);
  private readonly subscriptions = new Subscription();

  /** Most used first; labels come from `mode.<name>` in the catalogues. */
  readonly permissionModes = ['bypassPermissions', 'default', 'acceptEdits', 'plan', 'auto', 'manual'].filter((mode) =>
    CLAUDE_PERMISSION_MODES.has(mode),
  );

  readonly session = signal<AuthSession | null>(this.authService.currentSession);
  readonly runtimeError = signal<string | null>(null);
  readonly agents = signal<Agent[]>([]);
  readonly selectedAgentId = signal<string | null>(null);
  readonly selectedAgent = signal<Agent | null>(null);
  readonly powerShellSessionId = signal<string | null>(null);
  readonly workingDirectory = signal('');
  readonly pendingAction = signal(false);
  readonly activeCommandId = signal<string | null>(null);
  /** The chat entry (Claude bubble or PowerShell block) the active command writes into. */
  readonly activeEntryId = signal<string | null>(null);
  readonly terminalError = signal('');
  readonly loginUsername = signal('');
  readonly loginPassword = signal('');
  readonly showPassword = signal(false);
  readonly loginError = signal('');
  /** Translation key of a sign-in error (MFA steps). */
  readonly loginErrorKey = signal('');
  readonly loginStep = signal<LoginStep>('password');
  readonly mfaCode = signal('');
  readonly useRecoveryCode = signal(false);
  readonly mfaSetup = signal<MfaSetup | null>(null);
  /** Shown once after enrolment, then dropped from memory. */
  readonly recoveryCodes = signal<string[]>([]);
  readonly codesCopied = signal(false);
  readonly mfaBusy = signal(false);
  readonly claudeSessionId = signal<string | null>(null);
  /** The server-side conversation the Claude turns go to (the history). */
  readonly conversationId = signal<string | null>(null);
  /** The « Historique » panel: this agent's past conversations. */
  readonly historyPanel = signal<{ items: Conversation[]; loading: boolean; error: string } | null>(null);
  readonly claudePermissionMode = signal(DEFAULT_CLAUDE_PERMISSION_MODE);
  readonly pendingPermission = signal<PendingPermission | null>(null);
  readonly decidingPermission = signal(false);
  readonly showNotifications = signal(false);
  /** Phones: the toolbar settings fold behind one button so the chat keeps the screen. */
  readonly showControls = signal(false);
  /** The « Parcourir » panel: folders of the PC, listed through the agent. */
  readonly folderPicker = signal<{ path: string; folders: Folder[]; loading: boolean; error: string } | null>(null);
  readonly entries = signal<ChatEntry[]>(this.loadChatLog());
  /** Sent messages, oldest first, for ↑ / ↓ in the chat input. */
  readonly history = signal<string[]>(this.loadCommandHistory());
  /** The agent list arrived at least once since sign-in (before that, « offline » means « unknown »). */
  readonly agentsLoaded = signal(false);
  /** The « PC hors ligne » help: what to do when the agent does not answer. */
  readonly agentHelpOpen = signal(false);
  readonly agentHelpCopied = signal<string | null>(null);
  readonly restartCommand = AGENT_RESTART_COMMAND;
  readonly updateCommand = AGENT_UPDATE_COMMAND;

  private activeCommandSawProgress = false;
  private activeCommandLastSequence = 0;
  private resumedTerminalState = false;
  /** Live deltas that arrive while the command is being fetched and replayed. */
  private syncBuffer: Record<string, unknown>[] | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.restoreTerminalState();
    // Entries left running by a reload: only the restored command can finish one.
    if (this.activeCommandId() === null) {
      this.activeEntryId.set(null);
    }
    this.entries.update((log) => interruptStale(log, this.activeEntryId()));

    this.subscriptions.add(
      this.runtimeErrorService.error$.subscribe((message) => {
        this.runtimeError.set(message);
      }),
    );

    effect(() => {
      this.persistTerminalState();
    });

    // Pops the help up once per offline spell (a reload does not repeat it);
    // the status in the top bar reopens it.
    effect(() => {
      if (!this.agentsLoaded()) {
        return;
      }
      if (!this.agentOffline()) {
        this.forgetAgentHelpShown();
        return;
      }
      if (!this.agentHelpWasShown()) {
        this.rememberAgentHelpShown();
        this.agentHelpOpen.set(true);
      }
    });

    // Debounced: a streaming answer changes the log many times a second.
    effect(() => {
      const log = this.entries();
      if (this.persistTimer !== null) {
        globalThis.clearTimeout(this.persistTimer);
      }
      this.persistTimer = globalThis.setTimeout(() => {
        this.persistTimer = null;
        this.persistChatLog(log);
      }, 400);
    });

    this.subscriptions.add(
      this.authService.session$.subscribe((session) => {
        this.session.set(session);
        if (session === null) {
          this.eventStreamService.disconnect();
          this.selectedAgentId.set(null);
          this.selectedAgent.set(null);
          this.powerShellSessionId.set(null);
          this.claudeSessionId.set(null);
          this.conversationId.set(null);
          this.historyPanel.set(null);
          this.activeCommandId.set(null);
          this.activeEntryId.set(null);
          this.showNotifications.set(false);
          this.agents.set([]);
          this.agentsLoaded.set(false);
          this.agentHelpOpen.set(false);
          this.resetStreamingState();
          this.resumedTerminalState = false;
          // Messages and commands may hold secrets: nothing survives a sign-out
          // (AuthService.clearSession wipes the stored copies).
          this.entries.set([]);
          this.history.set([]);
          return;
        }

        this.eventStreamService.connect();
        this.refreshAll();
      }),
    );

    this.subscriptions.add(
      this.agentService.agents$.subscribe((agents) => {
        this.agents.set(agents);
        if (this.session() !== null) {
          this.agentsLoaded.set(true);
        }
        if (this.selectedAgentId() === null && agents.length > 0) {
          this.selectAgent(agents[0]);
          return;
        }
        const current = this.selectedAgentId();
        if (current !== null) {
          this.selectedAgent.set(agents.find((agent) => agent.id === current) ?? null);
        }
        if (!this.resumedTerminalState && this.selectedAgent() !== null) {
          this.resumedTerminalState = true;
          void this.resumePersistedTerminalContext();
        }
      }),
    );

    this.subscriptions.add(
      this.eventStreamService.events$.subscribe((event) => {
        this.handleRealtimeEvent(event);
      }),
    );

    // Whatever happened while the socket was down (phone asleep) was not
    // pushed to us: fetch it.
    this.subscriptions.add(
      this.eventStreamService.reconnected$.subscribe(() => {
        void this.resyncAfterReconnect();
      }),
    );
  }

  /**
   * Reloads what a reconnection may have missed: the agents' state and the
   * running turn (its events, approvals and final status), like after a reload.
   */
  private async resyncAfterReconnect(): Promise<void> {
    this.agentService.refresh();
    const commandId = this.activeCommandId();
    if (commandId === null || this.syncBuffer !== null) {
      return;
    }
    try {
      await this.syncActiveCommand(commandId);
    } catch {
      // Live events, or the next reconnection, still finish the entry.
    }
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
    }
  }

  @HostListener('window:keydown', ['$event'])
  onWindowKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
      if (this.hasSelectedText()) {
        return;
      }
      if (this.activeCommandId() !== null) {
        event.preventDefault();
        this.cancelActiveCommand();
      }
    }
  }

  controlsLocked(): boolean {
    return this.pendingAction() || this.activeCommandId() !== null;
  }

  selectedAgentStatus(): string {
    return this.selectedAgent()?.status ?? 'offline';
  }

  /** No PC at all, or the chosen one is not connected: nothing can be sent. */
  agentOffline(): boolean {
    return this.agents().length === 0 || this.selectedAgentStatus() === 'offline';
  }

  themeToggleLabel(): string {
    return this.theme.theme() === 'dark' ? 'theme.toLight' : 'theme.toDark';
  }

  openAgentHelp(): void {
    this.agentHelpOpen.set(true);
  }

  closeAgentHelp(): void {
    this.agentHelpOpen.set(false);
    this.agentHelpCopied.set(null);
  }

  copyAgentCommand(key: string, command: string): void {
    void this.writeClipboard(command)
      .then(() => {
        this.agentHelpCopied.set(key);
        globalThis.setTimeout(() => {
          if (this.agentHelpCopied() === key) {
            this.agentHelpCopied.set(null);
          }
        }, 1500);
      })
      .catch(() => undefined);
  }

  private agentHelpWasShown(): boolean {
    try {
      return globalThis.sessionStorage.getItem(AGENT_HELP_SHOWN_KEY) === '1';
    } catch {
      return false;
    }
  }

  private rememberAgentHelpShown(): void {
    try {
      globalThis.sessionStorage.setItem(AGENT_HELP_SHOWN_KEY, '1');
    } catch {
      /* private browsing: it may pop up again after a reload, no more */
    }
  }

  private forgetAgentHelpShown(): void {
    try {
      globalThis.sessionStorage.removeItem(AGENT_HELP_SHOWN_KEY);
    } catch {
      /* idem */
    }
  }

  displayError(): string | null {
    return this.terminalError() || this.runtimeError();
  }

  submitLogin(): void {
    this.loginError.set('');
    this.loginErrorKey.set('');
    this.authService.login(this.loginUsername(), this.loginPassword()).subscribe({
      next: (challenge) => {
        // The password is checked: don't keep it in memory (or on screen).
        this.loginPassword.set('');
        this.showPassword.set(false);
        this.mfaCode.set('');
        this.useRecoveryCode.set(false);
        if (challenge === 'verify') {
          this.loginStep.set('verify');
          return;
        }
        this.loginStep.set('setup');
        this.loadMfaSetup();
      },
      error: (errorResponse: unknown) => {
        this.loginError.set(this.extractHttpError(errorResponse, 'Sign-in failed'));
      },
    });
  }

  submitMfaCode(): void {
    const code = this.mfaCode().trim();
    if (code === '' || this.mfaBusy()) {
      return;
    }
    this.loginErrorKey.set('');
    this.mfaBusy.set(true);
    this.authService.verifyMfa(code).subscribe({
      next: () => {
        this.resetMfaState();
        this.runtimeErrorService.clear();
        this.refreshAll();
      },
      error: (error: unknown) => this.handleMfaError(error),
    });
  }

  submitMfaSetup(): void {
    const code = this.mfaCode().trim();
    if (code === '' || this.mfaBusy()) {
      return;
    }
    this.loginErrorKey.set('');
    this.mfaBusy.set(true);
    this.authService.confirmMfaSetup(code).subscribe({
      next: (codes) => {
        this.mfaBusy.set(false);
        this.mfaCode.set('');
        this.mfaSetup.set(null);
        this.recoveryCodes.set(codes);
        this.loginStep.set('codes');
      },
      error: (error: unknown) => this.handleMfaError(error),
    });
  }

  toggleRecoveryCode(): void {
    this.useRecoveryCode.set(!this.useRecoveryCode());
    this.mfaCode.set('');
    this.loginErrorKey.set('');
  }

  copyRecoveryCodes(): void {
    void this.writeClipboard(this.recoveryCodes().join('\n'))
      .then(() => this.codesCopied.set(true))
      .catch(() => this.loginErrorKey.set('login.mfa.copyFailed'));
  }

  /** "I saved them": the held-back session starts now. */
  finishEnrolment(): void {
    this.resetMfaState();
    this.authService.completeEnrolment();
    this.runtimeErrorService.clear();
    this.refreshAll();
  }

  backToPassword(): void {
    this.authService.cancelMfa();
    this.resetMfaState();
  }

  /** `ABCD EFGH …`: easier to type into an authenticator by hand. */
  groupSecret(secret: string): string {
    return secret.replace(/(.{4})/g, '$1 ').trim();
  }

  private loadMfaSetup(): void {
    this.mfaSetup.set(null);
    this.authService.mfaSetup().subscribe({
      next: (setup) => this.mfaSetup.set(setup),
      error: (error: unknown) => this.handleMfaError(error),
    });
  }

  private handleMfaError(error: unknown): void {
    this.mfaBusy.set(false);
    this.mfaCode.set('');
    const code = error instanceof HttpErrorResponse ? this.asRecord(error.error)?.['code'] : undefined;
    if (code === 'mfa_token_invalid') {
      // Expired or already used: start over from the password.
      this.backToPassword();
      this.loginErrorKey.set('login.mfa.expired');
      return;
    }
    if (error instanceof HttpErrorResponse && error.status === 429) {
      this.loginErrorKey.set('login.mfa.throttled');
      return;
    }
    if (code === 'mfa_locked') {
      this.loginErrorKey.set('login.mfa.locked');
      return;
    }
    this.loginErrorKey.set(code === 'mfa_invalid_code' ? 'login.mfa.invalidCode' : 'login.mfa.failed');
  }

  private resetMfaState(): void {
    this.loginStep.set('password');
    this.loginErrorKey.set('');
    this.mfaCode.set('');
    this.useRecoveryCode.set(false);
    this.mfaSetup.set(null);
    this.recoveryCodes.set([]);
    this.codesCopied.set(false);
    this.mfaBusy.set(false);
  }

  logout(): void {
    this.authService.logout().subscribe({
      next: () => {
        this.loginError.set('');
        this.resetMfaState();
        this.clearTerminalState();
      },
    });
  }

  refreshAll(): void {
    this.agentService.refresh();
    this.commandService.refresh();
  }

  selectAgent(agent: Agent): void {
    this.selectedAgentId.set(agent.id);
    this.selectedAgent.set(agent);
    this.terminalError.set('');
  }

  selectAgentById(agentId: string): void {
    const agent = this.agents().find((entry) => entry.id === agentId) ?? null;
    this.selectedAgentId.set(agentId);
    this.selectedAgent.set(agent);
    this.powerShellSessionId.set(null);
    this.claudeSessionId.set(null);
    this.conversationId.set(null);
    this.activeCommandId.set(null);
    this.activeEntryId.set(null);
    this.resetStreamingState();
    this.terminalError.set('');
    this.addNotice(`→ ${agent?.name ?? agentId}`);
  }

  /**
   * Leaves the current conversation (it stays in the history): the next
   * message starts a new one.
   */
  newConversation(): void {
    if (this.controlsLocked()) {
      return;
    }
    this.claudeSessionId.set(null);
    this.conversationId.set(null);
    this.entries.set([]);
    this.chatView()?.focus();
  }

  async openHistory(): Promise<void> {
    const agent = this.selectedAgent();
    if (agent === null) {
      return;
    }
    this.folderPicker.set(null);
    this.historyPanel.set({ items: [], loading: true, error: '' });
    try {
      const all = await firstValueFrom(this.conversationService.listConversations());
      if (this.historyPanel() !== null) {
        this.historyPanel.set({ items: all.filter((item) => item.agent === agent.id), loading: false, error: '' });
      }
    } catch (error) {
      if (this.historyPanel() !== null) {
        this.historyPanel.set({ items: [], loading: false, error: this.extractHttpError(error, 'History unavailable') });
      }
    }
  }

  /** Shows a past conversation; the next message continues it. */
  async openConversation(conversation: Conversation): Promise<void> {
    const panel = this.historyPanel();
    if (panel === null || this.controlsLocked()) {
      return;
    }
    this.historyPanel.set({ ...panel, loading: true, error: '' });
    try {
      const messages = await firstValueFrom(this.messageService.listMessages(conversation.id));
      this.resetStreamingState();
      this.claudeSessionId.set(null);
      this.conversationId.set(conversation.id);
      this.entries.set(capLog(entriesFromMessages(messages)));
      if (conversation.working_directory) {
        this.workingDirectory.set(conversation.working_directory);
      }
      this.historyPanel.set(null);
      this.showControls.set(false);
      // A turn still running on the PC: follow it like after a reload.
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant' && (last.status === 'pending' || last.status === 'running') && last.command_id) {
        this.activeEntryId.set(last.id);
        this.activeCommandId.set(last.command_id);
        try {
          await this.syncActiveCommand(last.command_id);
        } catch {
          // Live events still finish the entry.
        }
      }
      this.chatView()?.focus();
    } catch (error) {
      if (this.historyPanel() !== null) {
        this.historyPanel.set({ ...panel, loading: false, error: this.extractHttpError(error, 'Conversation unavailable') });
      }
    }
  }

  async deleteConversation(conversation: Conversation): Promise<void> {
    const panel = this.historyPanel();
    if (panel === null || !globalThis.confirm(this.transloco.translate('history.confirmDelete', { title: conversation.title }))) {
      return;
    }
    this.historyPanel.set({ ...panel, loading: true, error: '' });
    try {
      await firstValueFrom(this.conversationService.deleteConversation(conversation.id));
      if (this.conversationId() === conversation.id) {
        this.conversationId.set(null);
        this.entries.set([]);
      }
      this.historyPanel.set({ items: panel.items.filter((item) => item.id !== conversation.id), loading: false, error: '' });
    } catch (error) {
      this.historyPanel.set({ ...panel, loading: false, error: this.extractHttpError(error, 'Not deleted') });
    }
  }

  formatDate(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleString(this.transloco.getActiveLang(), { dateStyle: 'short', timeStyle: 'short' });
  }

  openFolderPicker(): void {
    void this.browseFolder(this.workingDirectory().trim());
  }

  parentOf(path: string): string {
    return parentPath(path);
  }

  chooseFolder(path: string): void {
    this.workingDirectory.set(path);
    this.folderPicker.set(null);
    this.showControls.set(false);
  }

  /**
   * Lists the sub-folders of `path` on the PC (the session's folder when empty)
   * with the structured `get_child_items` operation: no raw PowerShell needed.
   */
  async browseFolder(path: string): Promise<void> {
    const agent = this.selectedAgent();
    if (agent === null || this.pendingAction() || this.activeCommandId() !== null) {
      return;
    }
    this.folderPicker.set({ path, folders: [], loading: true, error: '' });

    if (this.powerShellSessionId() === null) {
      await this.runSessionCommand(agent, 'windows_powershell.session.create', {});
    }
    const sessionId = this.powerShellSessionId();
    if (sessionId === null) {
      const error = this.terminalError() || 'PowerShell session unavailable';
      this.terminalError.set('');
      this.folderPicker.set({ path, folders: [], loading: false, error });
      return;
    }

    // An empty field lists the session's folder (set when the session opened).
    const target = path || this.workingDirectory().trim();
    this.pendingAction.set(true);
    try {
      const created = await firstValueFrom(
        this.commandService.createCommand({
          agent_id: agent.id,
          provider: POWERSHELL_PROVIDER,
          action: 'windows_powershell.command.run',
          payload: {
            session_id: sessionId,
            operation: 'get_child_items',
            ...(target ? { path: target } : {}),
            max_items: 100,
          },
          timeout_seconds: 30,
        }),
      );
      const completed = await this.waitForCommand(created.id);
      if (this.folderPicker() === null) {
        return; // Closed meanwhile.
      }
      if (completed.status !== 'succeeded') {
        throw new Error(completed.error || 'Listing failed');
      }
      const folders = childDirectories(completed.result);
      this.folderPicker.set({
        path: target || (folders.length > 0 ? parentPath(folders[0].path) : ''),
        folders,
        loading: false,
        error: '',
      });
    } catch (error) {
      if (this.folderPicker() !== null) {
        this.folderPicker.set({ path, folders: [], loading: false, error: this.extractHttpError(error, 'Listing failed') });
      }
    } finally {
      this.pendingAction.set(false);
    }
  }

  closeSession(): void {
    const agent = this.selectedAgent();
    const sessionId = this.powerShellSessionId();
    if (agent === null || sessionId === null) {
      return;
    }
    void this.runSessionCommand(agent, 'windows_powershell.session.close', {
      session_id: sessionId,
    });
  }

  cancelActiveCommand(): void {
    const commandId = this.activeCommandId();
    if (commandId === null) {
      return;
    }

    this.commandService.cancelCommand(commandId).subscribe({
      error: (error) => {
        this.addNotice(this.extractHttpError(error, 'Cancel failed'));
      },
    });
  }

  /** A message typed in the chat: Claude, or PowerShell for `!command`. */
  onSend(text: string): void {
    const line = routeChatLine(text);
    if (line.kind === 'empty') {
      return;
    }
    this.recordHistory(text.trim());
    if (line.kind === 'claude') {
      void this.sendToClaude(line.text);
      return;
    }
    void this.runPowerShell(line.command);
  }

  private async sendToClaude(prompt: string): Promise<void> {
    const entryId = newEntryId();
    this.pushEntries(
      { id: newEntryId(), kind: 'user', text: prompt },
      { id: entryId, kind: 'claude', text: '', state: 'running' },
    );
    await this.startStreamingCommand(() => this.postClaudeTurn(prompt), 'Claude command failed', entryId);
  }

  /**
   * Sends the turn through the conversation API, so it lands in the history;
   * the server keeps the Claude session going from one turn to the next.
   */
  private async postClaudeTurn(prompt: string): Promise<string> {
    const agent = this.selectedAgent();
    if (agent === null) {
      throw new Error('No agent selected.');
    }
    const workingDirectory = this.workingDirectory().trim();
    const request = {
      content: prompt,
      permission_mode: this.claudePermissionMode(),
      ...(workingDirectory.length > 0 ? { working_directory: workingDirectory } : {}),
    };
    let conversationId = this.conversationId();
    if (conversationId !== null) {
      try {
        const sent = await firstValueFrom(this.messageService.createMessage(conversationId, request));
        return sent.command_id;
      } catch (error) {
        // Deleted from another device: start a fresh conversation instead.
        if (!(error instanceof HttpErrorResponse && error.status === 404)) {
          throw error;
        }
      }
    }
    const created = await firstValueFrom(
      this.conversationService.createConversation({
        agent_id: agent.id,
        provider: CLAUDE_PROVIDER,
        title: conversationTitle(prompt),
      }),
    );
    conversationId = created.id;
    this.conversationId.set(conversationId);
    const sent = await firstValueFrom(this.messageService.createMessage(conversationId, request));
    return sent.command_id;
  }

  private async runPowerShell(command: string): Promise<void> {
    const entryId = newEntryId();
    this.pushEntries({ id: entryId, kind: 'shell', command, output: '', state: 'running' });

    // The session opens on demand, in the working directory, on the first `!`.
    if (this.powerShellSessionId() === null) {
      const agent = this.selectedAgent();
      if (agent !== null) {
        await this.runSessionCommand(agent, 'windows_powershell.session.create', {
          working_directory: this.workingDirectory().trim() || undefined,
        });
      }
    }
    const sessionId = this.powerShellSessionId();
    if (sessionId === null) {
      const error = this.terminalError() || 'PowerShell session unavailable';
      // Shown in the block only, not also in the error banner.
      this.terminalError.set('');
      this.entries.update((log) => updateEntry(log, entryId, { state: 'failed', error }));
      return;
    }

    await this.startStreamingCommand(
      async () => {
        const agent = this.selectedAgent();
        if (agent === null) {
          throw new Error('No agent selected.');
        }
        const created = await firstValueFrom(
          this.commandService.createCommand({
            agent_id: agent.id,
            provider: POWERSHELL_PROVIDER,
            action: 'windows_powershell.command.run',
            payload: { session_id: sessionId, command },
            timeout_seconds: 60,
          }),
        );
        return created.id;
      },
      'PowerShell command failed',
      entryId,
    );
  }

  private handleRealtimeEvent(event: FabricEvent): void {
    if (event.type === 'agent.updated') {
      this.agentService.refresh();
      return;
    }
    if (event.type === 'command.event') {
      this.handleCommandEvent(event.payload);
      return;
    }
    if (event.type === 'command.permission_request') {
      this.handlePermissionRequest(event.payload);
      return;
    }
    if (event.type === 'command.updated') {
      this.handleCommandUpdated(event.payload);
    }
  }

  /** Claude Code is blocked on this tool call until the operator rules on it. */
  private handlePermissionRequest(payload: Record<string, unknown>): void {
    if (payload['command_id'] !== this.activeCommandId()) {
      return;
    }
    const request = this.asRecord(payload['permission_request']);
    if (request === null || typeof request['request_id'] !== 'string') {
      return;
    }
    if (request['decision'] !== 'pending') {
      // Answered elsewhere (another device) or expired: close the card here too.
      const requestId = request['request_id'];
      const decision =
        request['decision'] === 'allowed' || request['decision'] === 'denied' ? request['decision'] : 'expired';
      this.entries.update((log) =>
        log.map((entry) =>
          entry.kind === 'permission' && entry.requestId === requestId && entry.decision === 'pending'
            ? { ...entry, decision }
            : entry,
        ),
      );
      if (this.pendingPermission()?.requestId === requestId) {
        this.pendingPermission.set(null);
      }
      return;
    }

    const pending: PendingPermission = {
      requestId: request['request_id'],
      toolName: typeof request['tool_name'] === 'string' ? request['tool_name'] : 'tool',
      toolInput: this.asRecord(request['tool_input']) ?? {},
    };
    this.pendingPermission.set(pending);

    // Shown once (a reload replays the request); an older pending card expires.
    this.entries.update((log) =>
      capLog(
        openPermission(log, {
          id: newEntryId(),
          kind: 'permission',
          requestId: pending.requestId,
          tool: pending.toolName,
          hint: this.summarizeToolInput(pending.toolInput),
          decision: 'pending',
        }),
      ),
    );
  }

  /** The tool argument that makes the request decidable, for the card. */
  private summarizeToolInput(input: Record<string, unknown>): string {
    for (const key of ['command', 'file_path', 'path', 'pattern', 'url']) {
      const value = input[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim().split(/\r?\n/)[0].slice(0, 160);
      }
    }
    return '';
  }

  /** Answers the request the operator saw: a click on any other card does nothing. */
  decidePermission(requestId: string, allowed: boolean, reason = ''): void {
    void this.submitPermissionDecision(requestId, allowed, reason);
  }

  private async submitPermissionDecision(
    requestId: string,
    allowed: boolean,
    reason: string,
  ): Promise<void> {
    const pending = this.pendingPermission();
    const commandId = this.activeCommandId();
    if (this.decidingPermission()) {
      return;
    }
    if (pending === null || pending.requestId !== requestId) {
      // A stale card: never let it answer the request currently waiting.
      this.entries.update((log) =>
        log.map((entry) =>
          entry.kind === 'permission' && entry.requestId === requestId && entry.decision === 'pending'
            ? { ...entry, decision: 'expired' as const }
            : entry,
        ),
      );
      return;
    }
    if (commandId === null) {
      this.pendingPermission.set(null);
      this.closePendingPermissions('expired');
      return;
    }

    // Clear only after the call succeeds: losing the card on a failed request
    // would leave the turn blocked with no way to answer.
    this.decidingPermission.set(true);
    try {
      await firstValueFrom(
        this.commandService.decidePermission(
          commandId,
          pending.requestId,
          allowed ? 'allow' : 'deny',
          reason,
        ),
      );
      this.pendingPermission.set(null);
      this.entries.update((log) =>
        log.map((entry) =>
          entry.kind === 'permission' && entry.requestId === pending.requestId
            ? { ...entry, decision: allowed ? 'allowed' : 'denied', ...(reason ? { reason } : {}) }
            : entry,
        ),
      );
    } catch (error) {
      this.addNotice(this.extractHttpError(error, 'Décision non transmise'));
    } finally {
      this.decidingPermission.set(false);
    }
  }

  private closePendingPermissions(decision: 'expired'): void {
    this.entries.update((log) =>
      log.map((entry) =>
        entry.kind === 'permission' && entry.decision === 'pending' ? { ...entry, decision } : entry,
      ),
    );
  }

  /** Runs `create` (which returns the new command's id) and streams the command into `entryId`. */
  private async startStreamingCommand(
    create: () => Promise<string>,
    failureLabel: string,
    entryId: string,
  ): Promise<void> {
    const agent = this.selectedAgent();
    if (agent === null || this.activeCommandId() !== null) {
      this.entries.update((log) =>
        updateEntry(log, entryId, {
          state: 'failed',
          error: agent === null ? 'No agent selected.' : 'A command is already running.',
        }),
      );
      return;
    }

    this.terminalError.set('');
    this.resetStreamingState();
    this.activeEntryId.set(entryId);

    let commandId: string;
    try {
      commandId = await create();
    } catch (error) {
      this.entries.update((log) =>
        updateEntry(log, entryId, { state: 'failed', error: this.extractHttpError(error, failureLabel) }),
      );
      this.activeEntryId.set(null);
      this.resetStreamingState();
      return;
    }

    this.activeCommandId.set(commandId);
    try {
      await this.syncActiveCommand(commandId);
    } catch {
      // The command runs anyway: its live events and final `command.updated`
      // still finish the entry, so it is not marked failed here.
    }
  }

  private async runSessionCommand(
    agent: Agent,
    action: 'windows_powershell.session.create' | 'windows_powershell.session.close',
    payload: Record<string, unknown>,
  ): Promise<void> {
    this.pendingAction.set(true);
    this.terminalError.set('');

    try {
      const created = await firstValueFrom(
        this.commandService.createCommand({
          agent_id: agent.id,
          provider: POWERSHELL_PROVIDER,
          action,
          payload,
          timeout_seconds: 60,
        }),
      );

      const completed = await this.waitForCommand(created.id);
      this.captureSessionState(completed);
      if (completed.status !== 'succeeded') {
        throw new Error(completed.error || 'Session command failed');
      }
    } catch (error) {
      this.terminalError.set(this.extractHttpError(error, 'Session command failed'));
    } finally {
      this.pendingAction.set(false);
    }
  }

  private async waitForCommand(commandId: string): Promise<Command> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const command = await firstValueFrom(this.commandService.getCommand(commandId));
      if (FINAL_COMMAND_STATUSES.has(command.status)) {
        return command;
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 1000));
    }
    throw new Error('Command timed out while waiting for completion');
  }

  private handleCommandEvent(payload: Record<string, unknown>, replay = false): void {
    if (payload['command_id'] !== this.activeCommandId()) {
      return;
    }
    if (!replay && this.syncBuffer !== null) {
      // A fetch + replay is in flight: apply after it, in sequence order.
      this.syncBuffer.push(payload);
      return;
    }

    const commandEvent = this.asRecord(payload['event']);
    const eventPayload = this.asRecord(commandEvent?.['payload']);
    const sequence = commandEvent?.['sequence'];
    if (eventPayload === null || typeof sequence !== 'number') {
      return;
    }
    if (sequence <= this.activeCommandLastSequence) {
      return;
    }
    this.activeCommandLastSequence = sequence;

    const entryId = this.activeEntryId();
    // « Claude travaille : Bash… »: a status line, never part of the answer.
    const activity = readActivity(eventPayload);
    if (activity !== null) {
      if (entryId !== null) {
        this.entries.update((log) => setActivity(log, entryId, activity));
      }
      return;
    }

    const delta = eventPayload['delta'];
    if (typeof delta !== 'string' || entryId === null) {
      return;
    }

    this.activeCommandSawProgress = true;
    // PowerShell tags each chunk with its stream; Claude deltas are plain text.
    const stream = eventPayload['stream'] === 'stderr' ? 'stderr' : 'stdout';
    // The tool line Claude's call adds keeps the activity; answer text ends it.
    const keepsActivity = eventPayload['event'] === 'message.tool_use';
    this.entries.update((log) => {
      const next = appendText(log, entryId, delta, stream);
      return keepsActivity ? next : setActivity(next, entryId, null);
    });
  }

  private handleCommandUpdated(payload: Record<string, unknown>): void {
    const command = this.asCommand(payload['command']);
    if (command === null || command.id !== this.activeCommandId()) {
      return;
    }

    if (!FINAL_COMMAND_STATUSES.has(command.status)) {
      return;
    }

    this.captureSessionState(command);
    const entryId = this.activeEntryId();
    if (entryId !== null) {
      this.entries.update((log) => this.finishEntry(setActivity(log, entryId, null), entryId, command));
    }
    this.closePendingPermissions('expired');
    this.activeCommandId.set(null);
    this.activeEntryId.set(null);
    this.resetStreamingState();
  }

  /** Final state of a bubble or block; fills it from the result when nothing streamed. */
  private finishEntry(log: ChatEntry[], entryId: string, command: Command): ChatEntry[] {
    if (command.status === 'cancelled') {
      return updateEntry(log, entryId, { state: 'cancelled' });
    }
    if (command.status !== 'succeeded') {
      return updateEntry(log, entryId, { state: 'failed', error: this.commandFailureText(command) });
    }

    const envelope = (command.result ?? {}) as Record<string, unknown>;
    if (command.provider === CLAUDE_PROVIDER) {
      const text = envelope['text'];
      const filled =
        !this.activeCommandSawProgress && typeof text === 'string' ? updateEntry(log, entryId, { text }) : log;
      return updateEntry(filled, entryId, { state: 'done' });
    }

    const result = this.asRecord(envelope['result']) ?? envelope;
    let next = log;
    if (!this.activeCommandSawProgress) {
      const output = typeof result['stdout'] === 'string' ? result['stdout'] : '';
      const stderr = typeof result['stderr'] === 'string' ? result['stderr'] : '';
      next = updateEntry(next, entryId, { output, ...(stderr ? { stderr } : {}) });
    }
    const exitCode = result['exit_code'];
    return updateEntry(next, entryId, {
      state: 'done',
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
    });
  }

  private async syncActiveCommand(commandId: string): Promise<void> {
    // Live deltas arriving during the fetch would otherwise advance the sequence
    // past the replay and drop the start of the answer: hold them until after.
    this.syncBuffer = [];
    let command: Command;
    try {
      command = await firstValueFrom(this.commandService.getCommand(commandId));
    } catch (error) {
      this.flushSyncBuffer();
      throw error;
    }
    if (command.id !== this.activeCommandId()) {
      this.syncBuffer = null;
      return;
    }
    this.ensureActiveEntry(command);

    for (const event of command.events) {
      this.handleCommandEvent({ command_id: command.id, event }, true);
    }
    this.flushSyncBuffer();

    // Cards still pending here but no longer pending on the server are dead.
    const serverPending = new Set(
      (command.permission_requests ?? [])
        .filter((request) => request.decision === 'pending')
        .map((request) => request.request_id),
    );
    this.entries.update((log) =>
      log.map((entry) =>
        entry.kind === 'permission' && entry.decision === 'pending' && !serverPending.has(entry.requestId)
          ? { ...entry, decision: 'expired' as const }
          : entry,
      ),
    );

    // A permission can be raised while the browser is not listening (page
    // reload, dropped socket): recover it from the command itself.
    const pending = (command.permission_requests ?? []).find(
      (request) => request.decision === 'pending',
    );
    if (pending !== undefined) {
      this.handlePermissionRequest({
        command_id: command.id,
        permission_request: pending,
      });
    }

    if (FINAL_COMMAND_STATUSES.has(command.status)) {
      this.handleCommandUpdated({ command });
    }
  }

  private flushSyncBuffer(): void {
    const buffered = this.syncBuffer ?? [];
    this.syncBuffer = null;
    for (const payload of buffered) {
      this.handleCommandEvent(payload, true);
    }
  }

  /** After a reload the log may have lost the command's entry: give it one back. */
  private ensureActiveEntry(command: Command): void {
    const entryId = this.activeEntryId();
    if (entryId !== null && this.entries().some((entry) => entry.id === entryId)) {
      return;
    }
    const id = newEntryId();
    this.activeEntryId.set(id);
    this.pushEntries(
      command.provider === CLAUDE_PROVIDER
        ? { id, kind: 'claude', text: '', state: 'running' }
        : { id, kind: 'shell', command: '', output: '', state: 'running' },
    );
  }

  private async resumePersistedTerminalContext(): Promise<void> {
    const activeCommandId = this.activeCommandId();
    if (activeCommandId !== null) {
      // Events replay from the first one: empty the bubble so nothing shows twice.
      const entryId = this.activeEntryId();
      if (entryId !== null) {
        this.entries.update((log) =>
          log.map((entry) => {
            if (entry.id !== entryId) {
              return entry;
            }
            if (entry.kind === 'claude') {
              return { ...entry, text: '' };
            }
            return entry.kind === 'shell' ? { ...entry, output: '', stderr: undefined } : entry;
          }),
        );
      }
      this.activeCommandLastSequence = 0;
      try {
        await this.syncActiveCommand(activeCommandId);
      } catch {
        if (entryId !== null) {
          this.entries.update((log) => updateEntry(log, entryId, { state: 'cancelled' }));
        }
        this.closePendingPermissions('expired');
        this.activeCommandId.set(null);
        this.activeEntryId.set(null);
        this.resetStreamingState();
      }
      return;
    }

    const sessionId = this.powerShellSessionId();
    const agent = this.selectedAgent();
    if (sessionId === null || agent === null) {
      return;
    }

    try {
      const created = await firstValueFrom(
        this.commandService.createCommand({
          agent_id: agent.id,
          provider: POWERSHELL_PROVIDER,
          action: 'windows_powershell.session.status',
          payload: { session_id: sessionId },
          timeout_seconds: 20,
        }),
      );
      const completed = await this.waitForCommand(created.id);
      if (completed.status !== 'succeeded') {
        throw new Error(completed.error || 'Session restore failed');
      }
      this.captureSessionState(completed);
    } catch {
      this.powerShellSessionId.set(null);
    }
  }

  private captureSessionState(command: Command): void {
    const result = (command.result ?? {}) as Record<string, unknown>;

    if (command.provider === CLAUDE_PROVIDER) {
      // Claude Code returns a fresh session id on every resumed turn: always
      // adopt the latest one or the conversation silently forks.
      if (typeof result['session_id'] === 'string') {
        this.claudeSessionId.set(result['session_id']);
      }
      return;
    }

    if (command.provider !== POWERSHELL_PROVIDER) {
      return;
    }

    const sessionObject = this.asRecord(result['session']);

    if (sessionObject !== null && typeof sessionObject['session_id'] === 'string') {
      this.powerShellSessionId.set(sessionObject['session_id']);
      if (typeof sessionObject['working_directory'] === 'string') {
        this.workingDirectory.set(sessionObject['working_directory']);
      }
    }

    if (typeof result['session_id'] === 'string' && result['closed'] === true) {
      this.powerShellSessionId.set(null);
    }

    const nestedResult = this.asRecord(result['result']);
    if (nestedResult !== null && typeof nestedResult['path'] === 'string') {
      this.workingDirectory.set(nestedResult['path']);
    }
  }

  private commandFailureText(command: Command): string {
    if (!command.error) {
      return `Command ${command.status}`;
    }
    return command.provider === CLAUDE_PROVIDER ? explainClaudeFailure(command.error) : command.error;
  }

  private resetStreamingState(): void {
    this.pendingPermission.set(null);
    this.decidingPermission.set(false);
    this.activeCommandSawProgress = false;
    this.activeCommandLastSequence = 0;
  }

  private pushEntries(...added: ChatEntry[]): void {
    this.entries.update((log) => capLog([...log, ...added]));
  }

  private addNotice(text: string): void {
    this.pushEntries({ id: newEntryId(), kind: 'notice', text });
  }

  private restoreTerminalState(): void {
    try {
      const raw = globalThis.localStorage.getItem(TERMINAL_STATE_STORAGE_KEY);
      if (raw === null) {
        return;
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed['selectedAgentId'] === 'string') {
        this.selectedAgentId.set(parsed['selectedAgentId']);
      }
      if (typeof parsed['powerShellSessionId'] === 'string') {
        this.powerShellSessionId.set(parsed['powerShellSessionId']);
      }
      if (typeof parsed['activeCommandId'] === 'string') {
        this.activeCommandId.set(parsed['activeCommandId']);
      }
      if (typeof parsed['activeEntryId'] === 'string') {
        this.activeEntryId.set(parsed['activeEntryId']);
      }
      if (typeof parsed['workingDirectory'] === 'string' && parsed['workingDirectory'].length > 0) {
        this.workingDirectory.set(parsed['workingDirectory']);
      }
      if (typeof parsed['claudeSessionId'] === 'string') {
        this.claudeSessionId.set(parsed['claudeSessionId']);
      }
      if (typeof parsed['conversationId'] === 'string') {
        this.conversationId.set(parsed['conversationId']);
      }
      const storedMode = parsed[CLAUDE_PERMISSION_MODE_STATE_KEY];
      if (typeof storedMode === 'string' && CLAUDE_PERMISSION_MODES.has(storedMode)) {
        this.claudePermissionMode.set(storedMode);
      }
    } catch {
      this.clearTerminalState();
    }
  }

  private persistTerminalState(): void {
    if (this.session() === null) {
      this.clearTerminalState();
      return;
    }
    try {
      globalThis.localStorage.setItem(
        TERMINAL_STATE_STORAGE_KEY,
        JSON.stringify({
          selectedAgentId: this.selectedAgentId(),
          powerShellSessionId: this.powerShellSessionId(),
          activeCommandId: this.activeCommandId(),
          activeEntryId: this.activeEntryId(),
          workingDirectory: this.workingDirectory(),
          claudeSessionId: this.claudeSessionId(),
          conversationId: this.conversationId(),
          [CLAUDE_PERMISSION_MODE_STATE_KEY]: this.claudePermissionMode(),
        }),
      );
    } catch {
      // Ignore storage failures.
    }
  }

  private clearTerminalState(): void {
    try {
      globalThis.localStorage.removeItem(TERMINAL_STATE_STORAGE_KEY);
      globalThis.localStorage.removeItem(TERMINAL_HISTORY_STORAGE_KEY);
      globalThis.localStorage.removeItem(CHAT_LOG_STORAGE_KEY);
    } catch {
      // Ignore storage failures.
    }
  }

  private loadChatLog(): ChatEntry[] {
    try {
      return loadLog(globalThis.localStorage.getItem(CHAT_LOG_STORAGE_KEY));
    } catch {
      return [];
    }
  }

  private persistChatLog(log: ChatEntry[]): void {
    if (this.session() === null) {
      return;
    }
    try {
      globalThis.localStorage.setItem(CHAT_LOG_STORAGE_KEY, JSON.stringify(log));
    } catch {
      // Ignore storage failures (quota): the conversation stays on screen.
    }
  }

  private recordHistory(message: string): void {
    const history = this.history();
    if (history[history.length - 1] === message) {
      return;
    }
    const next = [...history, message].slice(-TERMINAL_HISTORY_LIMIT);
    this.history.set(next);
    if (this.session() === null) {
      return;
    }
    try {
      globalThis.localStorage.setItem(TERMINAL_HISTORY_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage failures.
    }
  }

  private loadCommandHistory(): string[] {
    try {
      const raw = globalThis.localStorage.getItem(TERMINAL_HISTORY_STORAGE_KEY);
      if (raw === null) {
        return [];
      }
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter((value): value is string => typeof value === 'string');
    } catch {
      return [];
    }
  }

  private hasSelectedText(): boolean {
    const selection = globalThis.getSelection?.();
    if (selection !== undefined && selection !== null && selection.toString().length > 0) {
      return true;
    }
    const active = globalThis.document.activeElement;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      return (active.selectionStart ?? 0) !== (active.selectionEnd ?? 0);
    }
    return false;
  }

  private async writeClipboard(value: string): Promise<void> {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(value);
      return;
    }
    throw new Error('Clipboard API unavailable');
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  }

  private asCommand(value: unknown): Command | null {
    const record = this.asRecord(value);
    if (record === null || typeof record['id'] !== 'string') {
      return null;
    }
    return record as unknown as Command;
  }

  private extractHttpError(
    errorResponse: unknown,
    fallback = 'Request failed',
  ): string {
    if (errorResponse instanceof Error) {
      return errorResponse.message || fallback;
    }
    if (
      typeof errorResponse === 'object' &&
      errorResponse !== null &&
      'error' in errorResponse
    ) {
      const payload = (errorResponse as { error: unknown }).error;
      return typeof payload === 'string' ? payload : JSON.stringify(payload);
    }
    return fallback;
  }
}
