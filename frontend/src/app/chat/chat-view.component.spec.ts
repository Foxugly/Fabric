import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslocoTestingModule } from '@jsverse/transloco';

import { ChatEntry } from './chat-log';
import { ChatViewComponent, PermissionDecision } from './chat-view.component';

describe('ChatViewComponent', () => {
  let fixture: ComponentFixture<ChatViewComponent>;
  let sent: string[];
  let decisions: PermissionDecision[];
  let cancels: number;

  function setup(entries: ChatEntry[], opts: { busy?: boolean; history?: string[] } = {}): HTMLElement {
    fixture.componentRef.setInput('entries', entries);
    fixture.componentRef.setInput('busy', opts.busy ?? false);
    fixture.componentRef.setInput('history', opts.history ?? []);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function input(): HTMLTextAreaElement {
    return fixture.nativeElement.querySelector('textarea.chat-input__text');
  }

  function type(value: string): void {
    const box = input();
    box.value = value;
    box.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }

  function key(name: string, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: name, cancelable: true, ...init });
    input().dispatchEvent(event);
    fixture.detectChanges();
    return event;
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [
        ChatViewComponent,
        TranslocoTestingModule.forRoot({ langs: { fr: {} }, translocoConfig: { availableLangs: ['fr'], defaultLang: 'fr' } }),
      ],
    });
    fixture = TestBed.createComponent(ChatViewComponent);
    sent = [];
    decisions = [];
    cancels = 0;
    fixture.componentInstance.send.subscribe((text) => sent.push(text));
    fixture.componentInstance.decide.subscribe((d) => decisions.push(d));
    fixture.componentInstance.cancel.subscribe(() => (cancels += 1));
  });

  afterEach(() => TestBed.resetTestingModule());

  it('explains what to do when the conversation is empty', () => {
    const el = setup([]);
    const items = el.querySelectorAll('.chat-help li');
    expect(items.length).toBe(5);
    expect(items[1].textContent).toContain('chat.help.powershell');
  });

  it('hides the help once there is a message', () => {
    const el = setup([{ id: 'n1', kind: 'notice', text: 'x' } as ChatEntry]);
    expect(el.querySelector('.chat-help')).toBeNull();
  });

  it('sends on Enter and clears the box', () => {
    setup([]);
    type('  bonjour ');
    const event = key('Enter');
    expect(event.defaultPrevented).toBe(true);
    expect(sent).toEqual(['bonjour']);
    expect(input().value).toBe('');
  });

  it('keeps Shift+Enter as a new line', () => {
    setup([]);
    type('a');
    key('Enter', { shiftKey: true });
    expect(sent).toEqual([]);
  });

  it('does not send while a turn is running', () => {
    setup([], { busy: true });
    type('encore');
    key('Enter');
    expect(sent).toEqual([]);
  });

  it('recalls earlier messages with the arrows', () => {
    setup([], { history: ['one', 'two'] });
    key('ArrowUp');
    expect(input().value).toBe('two');
    key('ArrowUp');
    expect(input().value).toBe('one');
    key('ArrowDown');
    expect(input().value).toBe('two');
    key('ArrowDown');
    expect(input().value).toBe('');
  });

  it('renders Claude markdown as text, never as HTML', () => {
    const el = setup([
      { id: 'u', kind: 'user', text: 'salut' },
      { id: 'c', kind: 'claude', text: 'Voir **ceci** <img src=x onerror=alert(1)>\n```sh\nls\n```', state: 'done' },
    ]);
    expect(el.querySelector('.msg--user')?.textContent).toContain('salut');
    const bubble = el.querySelector('.msg--claude') as HTMLElement;
    expect(bubble.querySelector('strong')?.textContent).toBe('ceci');
    expect(bubble.querySelector('img')).toBeNull();
    expect(bubble.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(bubble.querySelector('pre code')?.textContent).toBe('ls');
  });

  it('shows a PowerShell block with its command and output', () => {
    const el = setup([{ id: 's', kind: 'shell', command: 'dir', output: 'a.txt', state: 'done', exitCode: 1 }]);
    const block = el.querySelector('.shell') as HTMLElement;
    expect(block.textContent).toContain('PS> dir');
    expect(block.textContent).toContain('a.txt');
    expect(block.textContent).toContain('exit 1');
  });

  it('shows PowerShell errors apart and copies the whole block', async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text: string) => (writes.push(text), Promise.resolve()) },
    });
    const el = setup([{ id: 's', kind: 'shell', command: 'dir', output: 'a.txt', stderr: 'denied', state: 'done' }]);
    expect(el.querySelector('.shell__stderr')?.textContent).toContain('denied');
    expect(el.querySelector('.shell__output')?.textContent).not.toContain('denied');
    (el.querySelector('.shell .link-button') as HTMLButtonElement).click();
    expect(writes).toEqual(['a.txt\ndenied']);
  });

  it('answers a pending permission with the buttons', () => {
    const el = setup([
      { id: 'p', kind: 'permission', requestId: 'r', tool: 'Bash', hint: 'rm x', decision: 'pending' },
    ], { busy: true });
    (el.querySelector('.permission__allow') as HTMLButtonElement).click();
    expect(decisions).toEqual([{ requestId: 'r', allowed: true, reason: '' }]);
  });

  it('sends a typed message as the refusal reason while a permission is pending', () => {
    setup([
      { id: 'p', kind: 'permission', requestId: 'r', tool: 'Bash', hint: 'rm x', decision: 'pending' },
    ], { busy: true });
    type('pas ce fichier');
    key('Enter');
    expect(decisions).toEqual([{ requestId: 'r', allowed: false, reason: 'pas ce fichier' }]);
    expect(sent).toEqual([]);
  });

  it('binds each card buttons to its own request', () => {
    const el = setup([
      { id: 'p1', kind: 'permission', requestId: 'old', tool: 'Bash', hint: 'a', decision: 'pending' },
      { id: 'p2', kind: 'permission', requestId: 'new', tool: 'Bash', hint: 'b', decision: 'pending' },
    ], { busy: true });
    (el.querySelectorAll('.permission__deny')[0] as HTMLButtonElement).click();
    type('non');
    key('Enter');
    expect(decisions).toEqual([
      { requestId: 'old', allowed: false, reason: '' },
      { requestId: 'new', allowed: false, reason: 'non' },
    ]);
  });

  it('never denies a pending permission on an empty Enter', () => {
    setup([
      { id: 'p', kind: 'permission', requestId: 'r', tool: 'Bash', hint: 'rm x', decision: 'pending' },
    ], { busy: true });
    type('   ');
    key('Enter');
    expect(decisions).toEqual([]);
  });

  it('offers Stop only when there is a command to stop', () => {
    const el = setup([], { busy: true });
    expect(el.querySelector('.chat-input__stop')).toBeNull();
  });

  it('stops the running turn', () => {
    fixture.componentRef.setInput('canStop', true);
    const el = setup([], { busy: true });
    (el.querySelector('.chat-input__stop') as HTMLButtonElement).click();
    expect(cancels).toBe(1);
  });
});

describe('ChatViewComponent activity line', () => {
  let fixture: ComponentFixture<ChatViewComponent>;

  function render(entry: ChatEntry): HTMLElement {
    fixture.componentRef.setInput('entries', [entry]);
    fixture.componentRef.setInput('busy', true);
    fixture.componentRef.setInput('history', []);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [
        ChatViewComponent,
        TranslocoTestingModule.forRoot({ langs: { fr: {} }, translocoConfig: { availableLangs: ['fr'], defaultLang: 'fr' } }),
      ],
    });
    fixture = TestBed.createComponent(ChatViewComponent);
  });

  afterEach(() => TestBed.resetTestingModule());

  it('says which tool Claude is running, instead of the generic line', () => {
    const el = render({ id: 'c', kind: 'claude', text: 'Je regarde.', state: 'running', activity: { kind: 'tool', name: 'Bash' } });
    const line = el.querySelector('.msg__activity');
    expect(line?.textContent).toContain('chat.activity.tool');
    expect(line?.getAttribute('role')).toBe('status');
    expect(el.querySelector('.msg__thinking')).toBeNull();
  });

  it('shows thinking as the usual thinking line', () => {
    const el = render({ id: 'c', kind: 'claude', text: 'x', state: 'running', activity: { kind: 'thinking', name: '' } });
    expect(el.querySelector('.msg__activity')?.textContent).toContain('chat.thinking');
  });

  it('shows no activity once the turn is over', () => {
    const el = render({ id: 'c', kind: 'claude', text: 'fini', state: 'done', activity: { kind: 'tool', name: 'Bash' } });
    expect(el.querySelector('.msg__activity')).toBeNull();
  });
});
