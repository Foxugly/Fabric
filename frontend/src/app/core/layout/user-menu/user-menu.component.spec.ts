import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslocoTestingModule } from '@jsverse/transloco';

import frCatalog from '../../../../../public/i18n/fr.json';
import { UserMenuComponent } from './user-menu.component';

describe('UserMenuComponent', () => {
  let fixture: ComponentFixture<UserMenuComponent>;
  let picked: string[];

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const trigger = (): HTMLButtonElement => el().querySelector<HTMLButtonElement>('.user-trigger')!;
  const items = (): HTMLButtonElement[] => Array.from(el().querySelectorAll<HTMLButtonElement>('[role=menuitem]'));

  function open(): void {
    trigger().click();
    fixture.detectChanges();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [
        UserMenuComponent,
        TranslocoTestingModule.forRoot({
          langs: { fr: frCatalog },
          translocoConfig: { availableLangs: ['fr'], defaultLang: 'fr' },
          preloadLangs: true,
        }),
      ],
    });
    fixture = TestBed.createComponent(UserMenuComponent);
    fixture.componentRef.setInput('username', 'renaud');
    picked = [];
    fixture.componentInstance.notifications.subscribe(() => picked.push('notifications'));
    fixture.componentInstance.logout.subscribe(() => picked.push('logout'));
    fixture.detectChanges();
  });

  it('shows the signed-in user on a closed trigger', () => {
    expect(trigger().textContent).toContain('renaud');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(trigger().getAttribute('aria-label')).toBe('Menu utilisateur');
    expect(items()).toEqual([]);
  });

  it('opens on Notifications then a red Déconnexion', () => {
    open();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(items().map((b) => b.textContent!.trim())).toEqual(['Notifications', 'Déconnexion']);
    expect(items()[1].classList).toContain('user-menu__item--danger');
  });

  it('« Notifications » emits and closes the menu', () => {
    open();
    items()[0].click();
    fixture.detectChanges();
    expect(picked).toEqual(['notifications']);
    expect(items()).toEqual([]);
  });

  it('« Déconnexion » emits logout and closes the menu', () => {
    open();
    items()[1].click();
    fixture.detectChanges();
    expect(picked).toEqual(['logout']);
    expect(items()).toEqual([]);
  });

  it('closes on Escape and on a click outside, without emitting', () => {
    open();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(items()).toEqual([]);

    open();
    document.body.click();
    fixture.detectChanges();
    expect(items()).toEqual([]);
    expect(picked).toEqual([]);
  });

  it('stays open on a click inside the panel that is not an item', () => {
    open();
    el().querySelector<HTMLElement>('.user-menu__panel')!.click();
    fixture.detectChanges();
    expect(items().length).toBe(2);
  });
});
