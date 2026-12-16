# Piloter Claude Code depuis le chat Fabric

Depuis le 2026-12-12, Fabric affiche un **chat** (comme WPIA) à la place du
terminal. Chaque message part à Claude Code sur le PC choisi :

| Saisie | Destination |
|---|---|
| un message | provider `claude_code_local` sur l'agent |
| `!<commande>` (ex. `!git status`) | une commande de la session PowerShell de l'agent |

La session PowerShell s'ouvre toute seule au premier `!`, dans le répertoire de
travail ; le bouton **Fermer PowerShell** la ferme. Claude n'a pas besoin de
session PowerShell : il passe par son propre provider.

## Écran

- Tes messages à droite ; les réponses de Claude à gauche, écrites au fil de
  l'eau et mises en forme (paragraphes, titres, listes, gras, `code`, blocs de
  code avec **Copier**). La mise en forme passe uniquement par des liaisons
  Angular (`frontend/src/app/chat/markdown.ts`) : aucun HTML venu de Claude
  n'atteint la page.
- Une commande PowerShell s'affiche en bloc gris façon console (`PS> …`).
- **Entrée** envoie, **Maj+Entrée** passe à la ligne, **↑ / ↓** rappellent les
  messages précédents. **Stop** (ou `Ctrl+C`) arrête le tour en cours.
- Mise en page standard de la flotte (`STANDARD-frontend-layout.md`, comme
  Fleet) : barre du haut sombre (marque, état du PC au centre, puis
  affichage clair / sombre, langue, menu utilisateur avec **Notifications** et
  **Déconnexion**), barre de session, conversation, pied de page.
- Barre de session : PC, répertoire de travail (**Parcourir** liste les dossiers
  du PC via l'opération structurée `get_child_items`, sans PowerShell brut),
  mode d'autorisation de Claude (libellés en clair), **Historique**,
  **Nouvelle conversation** ; repliée derrière **Réglages** sous 1024 px.
  Chaque contrôle a une infobulle qui dit à quoi il sert.
- **Affichage clair ou sombre** : le bouton ☀ / ☾ bascule, le choix est gardé
  dans le `localStorage` (`theme`, clé de la flotte ; l'ancienne `fabric.theme`
  est reprise une fois) et survit à la déconnexion. Sans choix, Fabric suit le
  réglage du système (`prefers-color-scheme`). Les couleurs sont les jetons de
  la flotte (`frontend/src/styles/_tokens.scss`, classe `.dark-mode` sur
  `<html>`), plus les noms propres à Fabric qui en dérivent
  (`_fabric-aliases.scss`). Le thème est posé dans `main.ts` avant le démarrage
  d'Angular (la CSP interdit le script inline qui le ferait depuis `index.html`).
- **Conversation vide** : un encart « Comment ça marche ? » explique quoi
  taper, le `!` PowerShell, le dossier de travail, le mode d'autorisation et
  l'Historique. Il disparaît au premier message.
- **PC hors ligne** : quand l'agent du PC choisi est `offline` (ou qu'aucun PC
  n'est relié au compte), une fenêtre explique quoi faire : l'agent démarre à
  l'ouverture de session Windows (tâche planifiée « Fabric agent ») ; pour le
  relancer, `Start-ScheduledTask -TaskName "Fabric agent"` dans PowerShell
  (bouton **Copier**) ; sinon vérifier que le PC est allumé et en ligne, et
  mettre l'agent à jour après une mise à jour de Fabric (voir
  `agent/README.md`, « Mise à jour »). Elle s'ouvre seule **une fois** par
  période hors ligne (mémorisé dans le `sessionStorage` jusqu'au retour en
  ligne) ; l'état en haut à gauche (« hors ligne ? ») la rouvre à tout moment.
- L'affichage en cours est gardé dans le `localStorage` (borné à 200 messages /
  120 000 caractères) et effacé à la déconnexion.

## Historique

Les tours Claude passent par l'API des conversations
(`POST /api/v1/conversations/<id>/messages/`, avec `permission_mode` et
`working_directory`) : chaque conversation est enregistrée sur le serveur, au
nom de son propriétaire. **Historique** liste celles du PC choisi ; en ouvrir
une recharge ses messages et son dossier, et le message suivant la continue.
Une conversation se supprime depuis la liste (refusé tant qu'un tour tourne,
409). Les commandes `!` PowerShell ne sont pas enregistrées. La purge
quotidienne efface les conversations inactives depuis `FABRIC_RETENTION_DAYS`
(30 jours).

Modes de permission acceptés : `bypassPermissions` (défaut — aucun outil
ne demande d'autorisation), `default` (demande via le pont d'autorisation),
`acceptEdits`, `plan`, `auto`, `manual`. L'agent n'accepte toutefois que
`default` et `plan`, sauf si sa politique locale (`policy.toml` sur le PC, voir
[agent/README.md](../agent/README.md)) en autorise d'autres. Un mode refusé fait
échouer la commande ; le chat rappelle alors la ligne à ajouter dans
`policy.toml` et l'alternative : choisir `default` dans la barre du haut.

Pour autoriser le mode par défaut, sur le PC, dans
`%APPDATA%\fabric-agent\policy.toml`, puis relancer l'agent :

```toml
[claude_code_local]
allowed_permission_modes = ["default", "plan", "bypassPermissions"]
```

## Continuité de session

Claude Code renvoie un `session_id` à chaque tour. Le serveur le garde sur la
conversation (`external_id`) et le repasse en `--resume` au tour suivant, ce
qui donne une vraie conversation continue, quel que soit l'appareil.

**Nouvelle conversation** quitte la conversation (elle reste dans
l'historique) : le message suivant en ouvre une nouvelle.

## Répertoire de travail

Le champ « working directory » de la barre du haut sert **aussi** de `cwd` pour
Claude : c'est ce qui détermine le projet sur lequel Claude travaille, quels
`CLAUDE.md` sont chargés et quels fichiers sont accessibles. Changer ce champ
change de projet.

## Autorisations

Le mode par défaut est `bypassPermissions` : Claude utilise ses outils sans
rien demander. Avec le mode `default`, Claude **demande** avant d'utiliser un
outil : une carte « Claude demande l'autorisation : <outil> » apparaît dans la
conversation avec **Autoriser** / **Refuser**. Un message tapé pendant que la
carte attend est envoyé comme raison du refus.

Le tour est réellement suspendu sur le PC pendant ce temps. La raison d'un refus
est transmise à Claude. Détail du mécanisme :
[permission-bridge.md](permission-bridge.md).

Pour ne plus être interrompu, le mode `acceptEdits` : les modifications de
fichiers passent sans demande. **À utiliser en connaissance de cause** — un
prompt envoyé depuis Fabric modifie alors des fichiers sans confirmation.
Le mode `plan` donne un tour strictement en lecture.

## Affichage

Pendant un tour, la bulle de Claude affiche :

- le texte de la réponse au fil de l'eau (`message.delta`) ;
- une ligne `· <Outil>(<indice>)` à chaque appel d'outil (`message.tool_use`).

`Ctrl+C` ou le bouton **Stop** annule le tour : le processus `claude` est tué
sur la machine Windows, et la commande passe en `cancelled`.

## Notifications

Le tour est réellement suspendu pendant une demande d'autorisation, donc si tu
n'es pas devant l'écran, il attend. Le bouton **Notifications** de la barre du
haut configure une cible PushIT pour être prévenu.

La configuration est **par utilisateur, en base** (modèle `PushItTarget`, calqué
sur `accounts.PushItTarget` de FoxRunner) : « qui notifier » suit le propriétaire
de la commande, pas une clé globale. Il faut le jeton `apt_…` d'une application
PushIT ; il est stocké en base et rendu à son propre propriétaire, pour que
l'éditeur puisse l'afficher — c'est un jeton d'émission seule, il ne permet pas
de lire les notifications.

Quatre événements, cochables indépendamment :

| Événement | Défaut | Pourquoi |
|---|:--:|---|
| Autorisation demandée | ✅ | le tour est bloqué jusqu'à la réponse |
| Tour Claude terminé | ✅ | avec le début de la réponse |
| Tour en échec | ✅ | échec, annulation, expiration |
| Agent déconnecté | ❌ | seulement si des commandes étaient en cours |

Volontairement limité à Claude : un `git status` PowerShell qui se termine ne
mérite pas de faire vibrer un téléphone.

Décocher **Activé** coupe les notifications sans perdre le jeton. Et si PushIT
est injoignable, Fabric continue : l'envoi est sur un fil séparé, les échecs sont
journalisés et jamais propagés à la commande.

Les variables `PUSHIT_*` côté SSM ne servent que de repli quand un utilisateur
n'a aucune cible.

## Limites connues

- Un tour = un processus `claude -p`. Les hooks, MCP et skills configurés
  localement s'appliquent, mais il n'y a pas de session interactive persistante.
- Si Claude pose une question ou demande une décision, le tour se termine avec
  la question comme réponse ; il suffit de répondre par un nouveau message.
- Pas de reprise après rechargement **pendant** qu'un tour est en cours côté
  Claude : seul l'état PowerShell est resynchronisé au retour.
- Un tour est plafonné à 3600 s (60 min), le maximum de l'agent, envoyé par
  le chat et par l'API des conversations. Le silence ne l'arrête pas (un long
  appel d'outil ne produit rien) ; un agent à jour ne compte pas l'attente
  d'une approbation. Au-delà, le tour échoue avec « Tour arrêté après 60 min
  (limite) ».
