# Fabric installable sur téléphone (PWA) — design court

Approuvé par Renaud le 2026-12-16, sur le modèle de Fleet (Fleet_frontend#72).

**Intention.** Renaud parle à Claude sur son PC depuis son téléphone (autoriser / refuser,
relancer un tour). Il veut ouvrir Fabric comme une app : icône sur l'écran d'accueil, plein
écran, sans barre d'adresse.

**Approches.** A — PWA du frontend existant (**choisie** : petit effort, même login mot de
passe + TOTP, même API et même WebSocket, mise à jour à chaque déploiement). B — app native
(écartée : tous les écrans à refaire, APK à installer). C — responsive seul (inclus dans A).

**Ce qui est fait.**
- `frontend/public/manifest.webmanifest` : nom « Fabric », `lang: fr`, `start_url` et
  `scope` `/`, `display: standalone`, `background_color` = `--bg-deep` sombre, `theme_color` =
  `--bg` sombre (la barre du haut dans le thème par défaut). Icônes : renard Foxugly blanc
  sur le bleu d'accent de Fabric (`--accent` #1d4ed8), 192 et 512 `any`, 512 `maskable`
  (logo dans la zone sûre) et 180 `apple-touch-icon`. Noms versionnés (`-v1.png`) parce que
  nginx sert les PNG en `immutable` pour un an : changer une icône = nouveau nom.
- `index.html` : `<link rel="manifest">`, `apple-touch-icon`, `theme-color`,
  `mobile-web-app-capable`, `apple-mobile-web-app-*` (barre d'état iOS `black`),
  `viewport-fit=cover`.
- La barre du haut change de couleur avec le thème (clair / sombre, choix de l'opérateur ou
  réglage du téléphone) : `ThemeService` met à jour la balise `theme-color` à chaque
  changement (`THEME_COLORS`). Pas de script inline (la CSP l'interdit) : c'est `main.ts`
  qui l'applique avant le démarrage, comme le thème. iOS lit la couleur de sa barre d'état
  au lancement seulement (`black`), ce qui va avec le thème sombre par défaut.
- Zones sûres (`env(safe-area-inset-*)`) : gauche / droite sur le `.shell`, bas sur la zone
  de saisie (déjà là), l'écran de connexion et le panneau Notifications.
- **Pas de service worker** : Chrome et Safari installent sans ; pas de bundle périmé en
  cache, pas de changement de CSP. Hors ligne = page d'erreur normale.
- **CSP et nginx inchangés** (`deploy/nginx/fabric.foxugly.com.conf`) : `default-src 'self'`
  couvre le manifeste (`manifest-src`), `img-src 'self'` les icônes. Le build Angular copie
  `public/` à la racine de `dist/fabric-frontend/browser/`, la racine du vhost : le manifeste
  passe par `location /` (`no-store`, toujours frais), les PNG par le bloc `immutable`.
- Écrans à 360–430 px : connexion (mot de passe, code, activation TOTP, codes de secours),
  conversation (vide et remplie), réglages ouverts, Historique, aide « PC hors ligne »,
  Parcourir, Notifications. Aucun ne débordait ; corrigé : cibles tactiles ≥ 44 px sous
  960 px (boutons, listes, champs, « Copier », œil du mot de passe, ✕ de l'historique,
  cases des notifications), sortie PowerShell qui garde ses colonnes et défile dans son
  bloc au lieu de se replier lettre par lettre, marges du fil et de la connexion.

**Vérifié par.** Tests unitaires (`src/pwa-files.spec.ts` : manifeste valide, icônes aux bonnes
dimensions et versionnées, balises présentes, zones sûres ; `theme.service.spec.ts` : la
couleur suit le thème) ; build prod ; contrôle à 360, 390 et 430 px de chaque écran, clair et
sombre, avec Playwright en local (`ng serve`, API simulée) : `scrollWidth <= innerWidth`,
aucun élément hors écran hors d'un conteneur défilant, aucune cible tactile < 44 px, captures
relues. Le dépôt n'a pas de suite e2e en CI ; ce contrôle est local, pas en CI.

**Non-objectifs.** Notifications web push (PushIT s'en charge), hors-ligne, store. Agent et
backend inchangés.
