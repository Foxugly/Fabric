import { provideHttpClient, withInterceptors, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { ApiBaseService } from './api-base.service';
import { authInterceptor } from './auth.interceptor';
import { AuthService } from './auth.service';
import { EventStreamService } from './event-stream.service';

const USER = { id: 1, username: 'op', is_staff: false, is_superuser: false };

class FakeWebSocket {
  static urls: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(url: string) {
    FakeWebSocket.urls.push(url);
  }
  close(): void {}
}

describe('EventStreamService', () => {
  const realWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    localStorage.clear();
    FakeWebSocket.urls = [];
    (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr(), withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        {
          provide: ApiBaseService,
          useValue: {
            baseUrl: 'https://fabric.example/api/v1',
            buildUrl: (path: string) => `/api/v1${path}`,
          },
        },
      ],
    });
  });

  afterEach(() => {
    TestBed.inject(EventStreamService).disconnect();
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
    localStorage.clear();
  });

  it('opens the socket with a single-use ticket, never the access token', async () => {
    const http = TestBed.inject(HttpTestingController);
    const auth = TestBed.inject(AuthService);
    auth.login('op', 'secret-password').subscribe();
    http.expectOne('/api/v1/auth/login/').flush({ mfa_required: true, mfa_token: 'mfa' });
    auth.verifyMfa('123456').subscribe();
    http.expectOne('/api/v1/auth/mfa/verify/').flush({ access: 'access-1', user: USER });

    TestBed.inject(EventStreamService).connect();
    const ticket = http.expectOne('/api/v1/auth/ws-ticket/');
    expect(ticket.request.method).toBe('POST');
    expect(ticket.request.headers.get('Authorization')).toBe('Bearer access-1');
    ticket.flush({ ticket: 'one-shot', expires_in: 30 });
    await Promise.resolve();
    await Promise.resolve();

    expect(FakeWebSocket.urls).toEqual(['wss://fabric.example/ws/v1/events/?ticket=one-shot']);
    expect(FakeWebSocket.urls[0]).not.toContain('access-1');
  });

  it('does not connect without a session', () => {
    TestBed.inject(EventStreamService).connect();

    TestBed.inject(HttpTestingController).expectNone('/api/v1/auth/ws-ticket/');
    expect(FakeWebSocket.urls).toEqual([]);
  });
});

describe('EventStreamService reconnection', () => {
  const realWebSocket = globalThis.WebSocket;

  class ControlledSocket {
    static OPEN = 1;
    static instances: ControlledSocket[] = [];
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    closed = false;
    constructor(readonly url: string) {
      ControlledSocket.instances.push(this);
    }
    open(): void {
      this.readyState = 1;
      this.onopen?.();
    }
    close(): void {
      this.closed = true;
      this.readyState = 3;
    }
  }

  async function signIn(): Promise<void> {
    const http = TestBed.inject(HttpTestingController);
    const auth = TestBed.inject(AuthService);
    auth.login('op', 'secret-password').subscribe();
    http.expectOne('/api/v1/auth/login/').flush({ mfa_required: true, mfa_token: 'mfa' });
    auth.verifyMfa('123456').subscribe();
    http.expectOne('/api/v1/auth/mfa/verify/').flush({ access: 'access-1', user: USER });
  }

  async function grantTicket(name: string): Promise<ControlledSocket> {
    TestBed.inject(HttpTestingController).expectOne('/api/v1/auth/ws-ticket/').flush({ ticket: name, expires_in: 30 });
    await Promise.resolve();
    await Promise.resolve();
    return ControlledSocket.instances[ControlledSocket.instances.length - 1];
  }

  beforeEach(() => {
    localStorage.clear();
    ControlledSocket.instances = [];
    (globalThis as { WebSocket: unknown }).WebSocket = ControlledSocket;
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr(), withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        {
          provide: ApiBaseService,
          useValue: { baseUrl: 'https://fabric.example/api/v1', buildUrl: (path: string) => `/api/v1${path}` },
        },
      ],
    });
  });

  afterEach(() => {
    TestBed.inject(EventStreamService).disconnect();
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
    localStorage.clear();
  });

  for (const [label, fire] of [
    ['the page becomes visible', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['the network comes back', () => globalThis.dispatchEvent(new Event('online'))],
    ['the page is shown again', () => globalThis.dispatchEvent(new Event('pageshow'))],
  ] as const) {
    it(`reconnects at once when ${label} and the socket is not open`, async () => {
      await signIn();
      const service = TestBed.inject(EventStreamService);
      service.connect();
      const first = await grantTicket('t1');
      first.open();
      // The phone slept: the socket died without its close event reaching us.
      first.readyState = 3;

      fire();

      const second = await grantTicket('t2');
      expect(first.closed).toBe(true);
      expect(second.url).toContain('ticket=t2');
    });
  }

  it('leaves an open socket alone', async () => {
    await signIn();
    const service = TestBed.inject(EventStreamService);
    service.connect();
    (await grantTicket('t1')).open();

    globalThis.dispatchEvent(new Event('online'));

    TestBed.inject(HttpTestingController).expectNone('/api/v1/auth/ws-ticket/');
    expect(ControlledSocket.instances.length).toBe(1);
  });

  it('announces every reconnection, not the first connection', async () => {
    await signIn();
    const service = TestBed.inject(EventStreamService);
    let reconnections = 0;
    const subscription = service.reconnected$.subscribe(() => (reconnections += 1));
    service.connect();
    const first = await grantTicket('t1');
    first.open();
    expect(reconnections).toBe(0);

    first.readyState = 3;
    globalThis.dispatchEvent(new Event('online'));
    (await grantTicket('t2')).open();

    expect(reconnections).toBe(1);
    subscription.unsubscribe();
  });
});
