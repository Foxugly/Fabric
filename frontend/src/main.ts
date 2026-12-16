import { bootstrapApplication } from '@angular/platform-browser';
import { inject, provideAppInitializer, isDevMode } from '@angular/core';
import { provideTransloco } from '@jsverse/transloco';
import { provideHttpClient, withInterceptors, withXhr } from '@angular/common/http';
import { provideOptimus } from '@openng/optimus-ui/config';
import Aura from '@openng/optimus-ui-themes/aura';

import { AppComponent } from './app/app.component';
import { captureException, initSentry, sentryProviders } from './app/sentry';
import { authInterceptor } from './app/services/auth.interceptor';
import { AuthService } from './app/services/auth.service';
import { AVAILABLE_LANGS, DEFAULT_LANG, FALLBACK_LANG } from './app/i18n/available-languages';
import { LanguageService } from './app/i18n/language.service';
import { TranslocoHttpLoader } from './app/i18n/transloco-loader';
import { applyTheme } from './app/theme.service';

// Light or dark, before anything renders (the CSP blocks an inline script in
// index.html that would do it even earlier).
applyTheme();

// Before bootstrap, so a failure during startup is still reported.
const sentryEnabled = initSentry();

const reportRuntimeProblem = (message: string): void => {
  console.error(message);
  const fallback = globalThis.document.getElementById('fabric-bootstrap-fallback');
  if (fallback !== null) {
    fallback.textContent = message;
  }
  const overlay = globalThis.document.getElementById('fabric-runtime-error');
  if (overlay !== null) {
    overlay.textContent = message;
    overlay.style.display = 'block';
  }
};

globalThis.addEventListener('error', (event: ErrorEvent) => {
  reportRuntimeProblem(
    `Runtime error: ${event.message || 'Unknown error'}${
      event.filename ? ` @ ${event.filename}:${event.lineno}` : ''
    }`,
  );
});

globalThis.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  const reason =
    event.reason instanceof Error
      ? `${event.reason.name}: ${event.reason.message}`
      : String(event.reason);
  reportRuntimeProblem(`Unhandled promise rejection: ${reason}`);
});

bootstrapApplication(AppComponent, {
  providers: [
    provideHttpClient(withXhr(), withInterceptors([authInterceptor])),
    // i18n : Transloco, 5 langues, catalogues dans public/i18n/
    // (STANDARD-frontend-layout.md §5 et §5bis). Fabric n'en avait aucun.
    provideTransloco({
      config: {
        availableLangs: [...AVAILABLE_LANGS],
        defaultLang: DEFAULT_LANG,
        fallbackLang: FALLBACK_LANG,
        reRenderOnLangChange: true,
        prodMode: !isDevMode(),
      },
      loader: TranslocoHttpLoader,
    }),
    // Applique la langue retenue avant le premier rendu.
    provideAppInitializer(() => {
      inject(LanguageService).init();
    }),
    // Restaure la session depuis le cookie HttpOnly de refresh (le jeton
    // d'acces ne vit qu'en memoire) avant le premier rendu.
    provideAppInitializer(() => inject(AuthService).restore()),
    provideOptimus({
      theme: {
        preset: Aura,
        // Same switch as the fleet: ThemeService toggles .dark-mode on <html>.
        options: { darkModeSelector: '.dark-mode' },
      },
    }),
    ...(sentryEnabled ? sentryProviders() : []),
  ],
}).catch((error: unknown) => {
  captureException(error);
  reportRuntimeProblem(
    `Failed to bootstrap Fabric frontend: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
});
