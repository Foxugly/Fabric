import { ChangeDetectionStrategy, Component, ElementRef, inject, input, output, signal } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';

/**
 * User slot, last of the topmenu actions (fleet standard §6): a dropdown
 * anchored right — Notifications, then Déconnexion (red). Only rendered when
 * signed in (the sign-in screen is the only public page). Closes on an
 * outside click and on Escape, like the language switcher.
 */
@Component({
  selector: 'app-user-menu',
  standalone: true,
  imports: [TranslocoPipe],
  templateUrl: './user-menu.component.html',
  styleUrl: './user-menu.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'close()',
  },
})
export class UserMenuComponent {
  private readonly elementRef = inject(ElementRef<HTMLElement>);

  readonly username = input('');
  readonly notifications = output<void>();
  readonly logout = output<void>();

  protected readonly open = signal(false);

  protected toggle(): void {
    this.open.update((v) => !v);
  }

  protected close(): void {
    this.open.set(false);
  }

  protected onDocumentClick(event: MouseEvent): void {
    if (!this.open()) return;
    if (!this.elementRef.nativeElement.contains(event.target as Node)) {
      this.close();
    }
  }

  protected pick(action: 'notifications' | 'logout'): void {
    this.close();
    if (action === 'notifications') {
      this.notifications.emit();
    } else {
      this.logout.emit();
    }
  }
}
