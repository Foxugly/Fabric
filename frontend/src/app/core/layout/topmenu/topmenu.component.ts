import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { TooltipModule } from '@openng/optimus-ui/tooltip';

import { LanguageSwitcherComponent } from '../../../i18n/language-switcher/language-switcher.component';
import { ThemeService } from '../../../theme.service';
import { UserMenuComponent } from '../user-menu/user-menu.component';

/**
 * Fleet-standard topmenu (STANDARD-frontend-layout.md §Topmenu): dark bar,
 * brand on the left, centre zone, borderless actions theme → language → user
 * on the right, `[mode]` public | authenticated. Fabric has no router and a
 * single screen: no nav links (so no hamburger drawer); the centre zone takes
 * the projected `[slot=status]` content (the PC status).
 */
@Component({
  selector: 'app-topmenu',
  standalone: true,
  imports: [TooltipModule, TranslocoPipe, LanguageSwitcherComponent, UserMenuComponent],
  templateUrl: './topmenu.component.html',
  styleUrl: './topmenu.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TopmenuComponent {
  protected readonly theme = inject(ThemeService);

  readonly mode = input<'public' | 'authenticated'>('authenticated');
  readonly username = input('');

  readonly notifications = output<void>();
  readonly logout = output<void>();

  protected themeLabel(): string {
    return this.theme.theme() === 'dark' ? 'theme.toLight' : 'theme.toDark';
  }
}
