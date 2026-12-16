# Pont d'autorisation des outils Claude

## Le problème

En mode `-p` (non interactif), Claude Code ne peut pas afficher de demande
d'autorisation. Sans rien, tout outil qui en exige une est **refusé
silencieusement** et le tour se termine par « je n'ai pas pu ». Le contournement
habituel, `--permission-mode acceptEdits`, résout le blocage en supprimant la
question : Claude modifie alors les fichiers sans que personne ne valide.

Aucune des deux options n'est acceptable pour un outil qu'on pilote depuis une
page web : soit il ne sert à rien, soit il agit sans surveillance.

## Le mécanisme

Claude Code accepte `--permission-prompt-tool <outil MCP>` : au lieu d'afficher
un dialogue, il **appelle un outil MCP** et attend sa réponse. Fabric fournit
cet outil et le relaie jusqu'au navigateur.

```text
claude -p --permission-prompt-tool mcp__fabric__approval_prompt
   |
   | appel d'outil MCP (stdio)
   v
fabric_agent.permission_broker        processus lancé par claude lui-même
   |
   | socket loopback 127.0.0.1, jeton par exécution
   v
PermissionGateway                     dans l'agent Fabric
   |
   | session.action_required (WebSocket sortant)
   v
Backend Fabric                        PermissionRequest, commande -> waiting_user_action
   |
   | command.permission_request (WebSocket navigateur)
   v
Terminal web                          « allow » / « deny [raison] »
```

La décision repart en sens inverse : `POST /commands/<id>/permissions/<request_id>/`
→ `session.action_response` → la passerelle débloque le broker → le broker rend
à Claude `{"behavior": "allow"}` ou `{"behavior": "deny", "message": "…"}`.

Pendant tout ce temps, **le tour est réellement suspendu sur la machine** : le
processus `claude` attend la réponse de son outil MCP.

## Utilisation

Le mode de permission par défaut du chat est `bypassPermissions` : le pont
n'intervient pas. Il sert dès que le mode est `default` (choisi dans la barre du
haut), c'est-à-dire : demander. Quand Claude a besoin d'un outil, une carte
« Claude demande l'autorisation : <outil> » apparaît dans la conversation, avec
**Autoriser** / **Refuser** ; un message tapé pendant l'attente devient la raison
du refus. La raison d'un refus est transmise à Claude, qui en tient compte pour
la suite du tour.

Pour ne plus être interrompu : le mode `acceptEdits` (les modifications de
fichiers passent sans demande). Pour un tour strictement en lecture : le mode
`plan`.

## Choix de conception

**Le broker est synchrone et sans dépendance.** Claude Code le lance lui-même ;
`asyncio` sur stdin/stdout de Windows est une source d'ennuis connue, et ce
processus ne traite qu'une question à la fois. Tout ce qui est écrit sur stdout
et qui n'est pas une réponse JSON-RPC casse le protocole : les diagnostics vont
sur stderr.

**La passerelle est en loopback avec un jeton par exécution.** Elle écoute sur
`127.0.0.1` sur un port éphémère ; toute connexion doit présenter le jeton
généré au démarrage de l'agent, sinon elle est fermée sans réponse.

**Rien ne s'auto-approuve.** Sans opérateur joignable — passerelle sans
gestionnaire, connexion à Fabric perdue, erreur de publication — la réponse est
`deny`. Une panne ne doit jamais se traduire par une autorisation.

**Aucun délai côté pont.** Un humain est au bout : l'attente n'est bornée que
par une déconnexion, qui refuse tout ce qui est en attente (`fail_pending`), ou
par une annulation. Elle ne compte pas dans le plafond du tour : la passerelle
mesure, par commande, le temps passé à attendre une réponse
(`PermissionGateway.paused_seconds`), et le runner repousse d'autant la fin du
tour.

## Limites connues

- Le `timeout_seconds` du tour (3600 s, 60 min, envoyé par le chat) plafonne le
  **travail** de Claude : un agent à jour ne compte pas le temps de réflexion
  humain. Au-delà, le tour échoue avec « Tour arrêté après 60 min (limite) ».
  Le silence (un long appel d'outil) n'arrête jamais un tour avant ce plafond.
  Côté serveur, `started_at` est réinitialisé à la réponse : le reaper laisse
  donc toujours l'agent atteindre son propre plafond le premier.
- Une commande en `waiting_user_action` n'est jamais expirée par le temps : elle
  se termine par une réponse, une annulation, ou la déconnexion de l'agent.
- Une seule question à la fois attend une réponse dans le chat. Claude Code
  sérialise ses demandes d'autorisation, donc c'est suffisant en pratique.
- `bypassPermissions` court-circuite entièrement le pont, par construction.
- La politique locale de l'agent ([agent/README.md](../agent/README.md)) refuse
  par défaut `bypassPermissions`, `acceptEdits`, `permission_prompt: false`, les
  `allowed_tools` venus du serveur et tout `updated_input`. Chaque demande porte
  un `fingerprint`, et la réponse doit viser le même `command_id`.
