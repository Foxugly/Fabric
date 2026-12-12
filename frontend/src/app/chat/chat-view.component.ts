import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  Pipe,
  PipeTransform,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TranslocoPipe } from '@jsverse/transloco';

import { ChatEntry } from './chat-log';
import { Block, parseMarkdown } from './markdown';

export interface PermissionDecision {
  /** The request the clicked card shows: the app refuses any other. */
  requestId: string;
  allowed: boolean;
  reason: string;
}

/** Pure: re-parses only when a bubble's text changes. */
@Pipe({ name: 'markdown', standalone: true })
export class MarkdownPipe implements PipeTransform {
  transform(text: string): Block[] {
    return parseMarkdown(text);
  }
}

/**
 * The conversation with Claude on the operator's PC. Presentational: the app
 * component owns the commands and feeds `entries`. Claude's text is rendered
 * through bindings only (see markdown.ts), never as HTML.
 */
@Component({
  selector: 'fabric-chat-view',
  standalone: true,
  imports: [MarkdownPipe, NgTemplateOutlet, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="chat-log" #log (scroll)="onScroll()">
      <div class="chat-log__inner" #inner>
      @if (entries().length === 0) {
        <p class="chat-empty">{{ 'chat.empty' | transloco }}</p>
      }
      @for (entry of entries(); track entry.id) {
        @switch (entry.kind) {
          @case ('user') {
            <article class="msg msg--user"><p class="msg__plain">{{ entry.text }}</p></article>
          }
          @case ('claude') {
            <article class="msg msg--claude">
              @for (block of entry.text | markdown; track $index) {
                @switch (block.type) {
                  @case ('code') {
                    <div class="code">
                      <div class="code__bar">
                        <span>{{ block.lang }}</span>
                        <button type="button" class="link-button" (click)="copy(block.text, entry.id + ':' + $index)">
                          {{ (copied() === entry.id + ':' + $index ? 'chat.copied' : 'chat.copy') | transloco }}
                        </button>
                      </div>
                      <pre><code>{{ block.text }}</code></pre>
                    </div>
                  }
                  @case ('h') {
                    <h3><ng-container *ngTemplateOutlet="spans; context: { $implicit: block.spans }" /></h3>
                  }
                  @case ('ul') {
                    <ul>
                      @for (item of block.items; track $index) {
                        <li><ng-container *ngTemplateOutlet="spans; context: { $implicit: item }" /></li>
                      }
                    </ul>
                  }
                  @case ('ol') {
                    <ol>
                      @for (item of block.items; track $index) {
                        <li><ng-container *ngTemplateOutlet="spans; context: { $implicit: item }" /></li>
                      }
                    </ol>
                  }
                  @default {
                    <p><ng-container *ngTemplateOutlet="spans; context: { $implicit: block.spans }" /></p>
                  }
                }
              }
              @if (entry.state === 'running' && entry.text.length === 0) {
                <p class="msg__thinking" role="status">{{ 'chat.thinking' | transloco }}</p>
              }
              @if (entry.state === 'failed') {
                <p class="msg__error">{{ entry.error || ('chat.failed' | transloco) }}</p>
              }
              @if (entry.state === 'cancelled') {
                <p class="msg__muted">{{ 'chat.stopped' | transloco }}</p>
              }
              @if (entry.state !== 'running' && entry.text.length > 0) {
                <footer class="msg__foot">
                  <button type="button" class="link-button" (click)="copy(entry.text, entry.id)">
                    {{ (copied() === entry.id ? 'chat.copied' : 'chat.copy') | transloco }}
                  </button>
                </footer>
              }
            </article>
          }
          @case ('shell') {
            <article class="shell">
              <div class="shell__head">
                <span class="shell__command">PS&gt; {{ entry.command }}</span>
                @if (shellText(entry).length > 0) {
                  <button type="button" class="link-button" (click)="copy(shellText(entry), entry.id)">
                    {{ (copied() === entry.id ? 'chat.copied' : 'chat.copy') | transloco }}
                  </button>
                }
              </div>
              @if (entry.output.length > 0) {
                <pre class="shell__output">{{ entry.output }}</pre>
              }
              @if (entry.stderr) {
                <pre class="shell__stderr">{{ entry.stderr }}</pre>
              }
              @if (entry.exitCode !== undefined && entry.exitCode !== 0) {
                <div class="shell__exit">[exit {{ entry.exitCode }}]</div>
              }
              @if (entry.state === 'failed') {
                <div class="msg__error">{{ entry.error || ('chat.failed' | transloco) }}</div>
              }
              @if (entry.state === 'cancelled') {
                <div class="msg__muted">{{ 'chat.stopped' | transloco }}</div>
              }
            </article>
          }
          @case ('permission') {
            <article class="permission" [class.permission--closed]="entry.decision !== 'pending'">
              <div class="permission__what">
                <span class="permission__title">{{ 'chat.permissionAsk' | transloco: { tool: entry.tool } }}</span>
                @if (entry.hint) {
                  <code class="permission__hint">{{ entry.hint }}</code>
                }
              </div>
              @if (entry.decision === 'pending') {
                <div class="permission__actions">
                  <button type="button" class="permission__allow" [disabled]="deciding()" (click)="decideNow(entry.requestId, true)">
                    {{ 'approval.allow' | transloco }}
                  </button>
                  <button type="button" class="permission__deny" [disabled]="deciding()" (click)="decideNow(entry.requestId, false)">
                    {{ 'approval.deny' | transloco }}
                  </button>
                </div>
              } @else {
                <span class="permission__verdict">
                  {{ 'chat.' + entry.decision | transloco }}
                  @if (entry.reason) {
                    — {{ entry.reason }}
                  }
                </span>
              }
            </article>
          }
          @default {
            <p class="notice">{{ $any(entry).text }}</p>
          }
        }
      }
      </div>
    </div>

    <ng-template #spans let-spans>
      @for (span of spans; track $index) {
        @if (span.code) {
          <code>{{ span.text }}</code>
        } @else if (span.bold) {
          <strong>{{ span.text }}</strong>
        } @else {
          <span class="span">{{ span.text }}</span>
        }
      }
    </ng-template>

    <form class="chat-input" (submit)="$event.preventDefault(); submit()">
      <textarea
        #box
        class="chat-input__text"
        rows="2"
        [value]="draft()"
        [disabled]="disabled()"
        [placeholder]="(hasPending() ? 'chat.reasonPlaceholder' : 'chat.placeholder') | transloco"
        [attr.aria-label]="'chat.placeholder' | transloco"
        (input)="draft.set(box.value)"
        (keydown)="onKeydown($event)"
      ></textarea>
      <div class="chat-input__actions">
        @if (canStop()) {
          <button type="button" class="chat-input__stop" (click)="cancel.emit()">{{ 'chat.stop' | transloco }}</button>
        }
        <button type="submit" class="chat-input__send" [disabled]="disabled() || (busy() && !hasPending())">
          {{ 'chat.send' | transloco }}
        </button>
      </div>
    </form>
  `,
  styles: [`
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      height: 100%;
    }

    .chat-log {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 16px 18px;
    }

    .chat-log__inner {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .chat-empty,
    .notice {
      align-self: center;
      color: #8b9bb0;
      font-size: 13px;
      text-align: center;
      white-space: pre-wrap;
    }

    .msg {
      max-width: min(860px, 92%);
      border-radius: 12px;
      padding: 10px 14px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .msg--user {
      align-self: flex-end;
      background: #1d4ed8;
      color: #f8fbff;
    }

    .msg__plain {
      margin: 0;
      white-space: pre-wrap;
    }

    .msg--claude {
      align-self: flex-start;
      background: #111827;
      border: 1px solid #1f2a37;
      color: #e5edf5;
    }

    .msg--claude p,
    .msg--claude ul,
    .msg--claude ol {
      margin: 0 0 8px;
      white-space: pre-wrap;
    }

    .msg--claude ul,
    .msg--claude ol {
      padding-left: 22px;
    }

    .msg--claude h3 {
      margin: 6px 0 8px;
      font-size: 15px;
    }

    .msg--claude code,
    .permission__hint {
      font-family: Consolas, "Courier New", monospace;
      font-size: 12.5px;
      background: #0b1220;
      border-radius: 4px;
      padding: 1px 4px;
    }

    .code {
      margin: 0 0 8px;
      border: 1px solid #25384a;
      border-radius: 8px;
      overflow: hidden;
    }

    .code__bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 2px 10px;
      background: #0b1220;
      color: #8b9bb0;
      font-size: 12px;
    }

    .code pre {
      margin: 0;
      padding: 10px 12px;
      background: #05080c;
      overflow-x: auto;
    }

    .code pre code {
      background: none;
      padding: 0;
      white-space: pre;
    }

    .msg__thinking,
    .msg__muted {
      color: #8b9bb0;
      font-style: italic;
    }

    .msg__error {
      color: #fca5a5;
      white-space: pre-wrap;
    }

    .msg__foot {
      display: flex;
      justify-content: flex-end;
    }

    .link-button {
      background: none;
      border: none;
      color: #93c5fd;
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      padding: 2px 4px;
      height: auto;
    }

    .shell {
      align-self: stretch;
      background: #1a1f26;
      border: 1px solid #2f3742;
      border-radius: 8px;
      padding: 8px 12px;
      font-family: Consolas, "Courier New", monospace;
      font-size: 12.5px;
      color: #d4d9e0;
    }

    .shell__head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }

    .shell__command {
      color: #93c5fd;
      overflow-wrap: anywhere;
    }

    .shell__stderr {
      margin: 6px 0 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: #fca5a5;
    }

    .shell__output {
      margin: 6px 0 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .shell__exit {
      color: #fbbf24;
    }

    .permission {
      align-self: stretch;
      padding: 12px 14px;
      border-radius: 10px;
      background: #2b2410;
      border: 1px solid #b78a2b;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
    }

    .permission--closed {
      opacity: 0.7;
    }

    .permission__what {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    .permission__title {
      font-weight: 600;
      color: #ffd98a;
    }

    .permission__hint {
      color: #d8c9a4;
      overflow-wrap: anywhere;
    }

    .permission__actions {
      display: flex;
      gap: 10px;
    }

    /* Comfortable touch targets: this is answered from a phone. */
    .permission__allow,
    .permission__deny {
      min-height: 44px;
      min-width: 116px;
      font-weight: 600;
      border-radius: 8px;
      color: #f8fbff;
      cursor: pointer;
    }

    .permission__allow {
      background: #15803d;
      border: 1px solid #1a9c4b;
    }

    .permission__deny {
      background: #b91c1c;
      border: 1px solid #d33;
    }

    .permission__verdict {
      color: #d8c9a4;
    }

    .chat-input {
      display: flex;
      gap: 10px;
      align-items: flex-end;
      padding: 12px 18px calc(12px + env(safe-area-inset-bottom));
      border-top: 1px solid #1f2a37;
      background: #0b1016;
    }

    .chat-input__text {
      flex: 1;
      resize: vertical;
      min-height: 44px;
      max-height: 40vh;
      border-radius: 8px;
      border: 1px solid #25384a;
      background: #111827;
      color: inherit;
      padding: 10px 12px;
      font: inherit;
    }

    .chat-input__actions {
      display: flex;
      gap: 8px;
    }

    .chat-input__actions button {
      height: 44px;
      border-radius: 8px;
      padding: 0 16px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      color: #f8fbff;
    }

    .chat-input__send {
      background: #1d4ed8;
      border: 1px solid #3267c3;
    }

    .chat-input__stop {
      background: #1f2937;
      border: 1px solid #374151;
    }

    .chat-input__actions button:disabled {
      opacity: 0.55;
      cursor: default;
    }
  `],
})
export class ChatViewComponent {
  readonly entries = input<ChatEntry[]>([]);
  readonly busy = input(false);
  /** A remote command exists that Stop can cancel. */
  readonly canStop = input(false);
  readonly disabled = input(false);
  readonly deciding = input(false);
  /** Earlier messages, oldest first, for ↑ / ↓. */
  readonly history = input<string[]>([]);

  readonly send = output<string>();
  readonly decide = output<PermissionDecision>();
  readonly cancel = output<void>();

  readonly draft = signal('');
  readonly copied = signal<string | null>(null);

  private readonly log = viewChild<ElementRef<HTMLElement>>('log');
  private readonly inner = viewChild<ElementRef<HTMLElement>>('inner');
  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private historyIndex: number | null = null;
  private historyDraft = '';
  private stickToBottom = true;

  constructor() {
    // The layout settles after the first render (translations, fonts, toolbar
    // wrap) and answers grow while streaming: keep the latest message in view
    // whenever the log or its content changes size.
    afterNextRender(() => {
      const log = this.log()?.nativeElement;
      const inner = this.inner()?.nativeElement;
      if (log === undefined || inner === undefined || typeof ResizeObserver === 'undefined') {
        return;
      }
      const observer = new ResizeObserver(() => {
        if (this.stickToBottom) {
          this.scrollToBottom();
        }
      });
      observer.observe(log);
      observer.observe(inner);
      this.destroyRef.onDestroy(() => observer.disconnect());
    });

    effect(() => {
      this.entries();
      if (this.stickToBottom) {
        afterNextRender(() => this.scrollToBottom(), { injector: this.injector });
      }
    });
  }

  hasPending(): boolean {
    return this.pendingRequestId() !== null;
  }

  /** The newest card still waiting for an answer (a typed message answers it). */
  private pendingRequestId(): string | null {
    const entries = this.entries();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry.kind === 'permission' && entry.decision === 'pending') {
        return entry.requestId;
      }
    }
    return null;
  }

  /** What « Copier » puts on the clipboard for a PowerShell block. */
  shellText(entry: Extract<ChatEntry, { kind: 'shell' }>): string {
    return [entry.output, entry.stderr ?? ''].filter((part) => part.length > 0).join('\n');
  }

  focus(): void {
    this.box()?.nativeElement.focus();
  }

  onScroll(): void {
    const el = this.log()?.nativeElement;
    if (el !== undefined) {
      this.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    }
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.submit();
      return;
    }
    if (event.key === 'ArrowUp' && !this.draft().includes('\n')) {
      if (this.recall(-1)) {
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'ArrowDown' && this.historyIndex !== null) {
      event.preventDefault();
      this.recall(1);
    }
  }

  submit(): void {
    const text = this.draft().trim();
    const pending = this.pendingRequestId();
    if (pending !== null) {
      // An empty Enter (a stray tap on a phone) must never refuse a tool call.
      if (text.length > 0) {
        this.decideNow(pending, false, text);
      }
      return;
    }
    if (text.length === 0 || this.busy() || this.disabled()) {
      return;
    }
    this.send.emit(text);
    this.setDraft('');
    this.historyIndex = null;
    this.stickToBottom = true;
  }

  decideNow(requestId: string, allowed: boolean, reason = ''): void {
    if (this.deciding()) {
      return;
    }
    this.decide.emit({ requestId, allowed, reason });
    if (reason.length > 0) {
      this.setDraft('');
    }
  }

  copy(text: string, key: string): void {
    void navigator.clipboard?.writeText(text).then(() => {
      this.copied.set(key);
      globalThis.setTimeout(() => {
        if (this.copied() === key) {
          this.copied.set(null);
        }
      }, 1500);
    });
  }

  private recall(direction: -1 | 1): boolean {
    const history = this.history();
    if (history.length === 0) {
      return false;
    }
    if (direction === -1) {
      if (this.historyIndex === null) {
        this.historyDraft = this.draft();
        this.historyIndex = history.length - 1;
      } else if (this.historyIndex > 0) {
        this.historyIndex -= 1;
      }
      this.setDraft(history[this.historyIndex]);
      return true;
    }
    if (this.historyIndex === null) {
      return false;
    }
    if (this.historyIndex < history.length - 1) {
      this.historyIndex += 1;
      this.setDraft(history[this.historyIndex]);
    } else {
      this.historyIndex = null;
      this.setDraft(this.historyDraft);
    }
    return true;
  }

  private setDraft(value: string): void {
    this.draft.set(value);
    const box = this.box()?.nativeElement;
    if (box !== undefined) {
      box.value = value;
    }
  }

  private scrollToBottom(): void {
    const el = this.log()?.nativeElement;
    if (el !== undefined) {
      el.scrollTop = el.scrollHeight;
    }
  }
}
