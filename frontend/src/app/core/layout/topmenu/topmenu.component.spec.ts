import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslocoTestingModule } from '@jsverse/transloco';

import frCatalog from '../../../../../public/i18n/fr.json';
import { THEME_STORAGE_KEY, ThemeService } from '../../../theme.service';
import { TopmenuComponent } from './topmenu.component';

@Component({
  standalone: true,
  imports: [TopmenuComponent],
  template: `
    <app-topmenu [mode]="mode" username="renaud" (notifications)="events.push('notifications')" (logout)="events.push('logout')">
      <span slot="status" class="projected-status">PC en ligne</span>
    </app-topmenu>
  `,
})
class HostComponent {
  mode: 'public' | 'authenticated' = 'authenticated';
  events: string[] = [];
}

describe('TopmenuComponent', () => {
  let fixture: ComponentFixture<HostComponent>;

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;

  function render(mode: 'public' | 'authenticated'): void {
    fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.mode = mode;
    fixture.detectChanges();
  }

  beforeEach(() => {
    localStorage.clear();
    globalThis.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof globalThis.matchMedia;
    TestBed.configureTestingModule({
      imports: [
        HostComponent,
        TranslocoTestingModule.forRoot({
          langs: { fr: frCatalog },
          translocoConfig: { availableLangs: ['fr'], defaultLang: 'fr' },
          preloadLangs: true,
        }),
      ],
    });
  });

  it('shows the brand, and the actions in the fleet order: theme → language → user', () => {
    render('authenticated');
    expect(el().querySelector('.topbar__brand-name')!.textContent).toContain('Fabric');
    const actions = Array.from(el().querySelector('.topbar__actions')!.children).map((c) =>
      c.classList.contains('topbar__icon-btn') ? 'theme' : c.tagName.toLowerCase(),
    );
    expect(actions).toEqual(['theme', 'app-language-switcher', 'app-user-menu']);
  });

  it('projects the PC status into the centre zone', () => {
    render('authenticated');
    expect(el().querySelector('.topbar__nav .projected-status')).not.toBeNull();
  });

  it('public mode (sign-in screen) has no user menu', () => {
    render('public');
    expect(el().querySelector('app-user-menu')).toBeNull();
    expect(el().querySelector('app-language-switcher')).not.toBeNull();
  });

  it('the theme button toggles and persists the theme, labelled for the next one', () => {
    render('authenticated');
    const theme = TestBed.inject(ThemeService);
    theme.set('dark');
    fixture.detectChanges();
    const button = el().querySelector<HTMLButtonElement>('.topbar__icon-btn')!;
    expect(button.getAttribute('aria-label')).toBe('Passer en affichage clair');

    button.click();
    fixture.detectChanges();

    expect(theme.theme()).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(button.getAttribute('aria-label')).toBe('Passer en affichage sombre');
  });

  it('relays the user menu actions', () => {
    render('authenticated');
    const trigger = el().querySelector<HTMLButtonElement>('.user-trigger')!;
    for (const index of [0, 1]) {
      trigger.click();
      fixture.detectChanges();
      el().querySelectorAll<HTMLButtonElement>('[role=menuitem]')[index].click();
      fixture.detectChanges();
    }
    expect(fixture.componentInstance.events).toEqual(['notifications', 'logout']);
  });
});
