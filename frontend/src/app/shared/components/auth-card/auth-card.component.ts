import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CardModule } from '@openng/optimus-ui/card';

/**
 * Shared auth card (STANDARD-frontend-layout.md §Auth): the centred ~420px
 * <p-card> with a header (icon + title, centred) used by every sign-in step
 * (password, second factor, enrolment, recovery codes). The form is projected.
 */
@Component({
  selector: 'app-auth-card',
  standalone: true,
  imports: [CardModule],
  template: `
    <div class="auth-card">
      <p-card>
        <ng-template #header>
          <div class="card-header">
            <i [class]="icon()" class="auth-brand-icon" aria-hidden="true"></i>
            <h1 class="brand">{{ title() }}</h1>
          </div>
        </ng-template>
        <ng-content />
      </p-card>
    </div>
  `,
  styleUrl: './auth-card.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AuthCardComponent {
  readonly icon = input.required<string>();
  readonly title = input.required<string>();
}
