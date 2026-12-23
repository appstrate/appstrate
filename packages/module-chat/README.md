# @appstrate/module-chat

Module Appstrate — chat conversationnel first-party au-dessus de la plateforme.

Dans la valeur par défaut de `MODULES` ; retirer `@appstrate/module-chat` de `MODULES` le désactive. Désactivé = zéro empreinte (pas de routes, pas de flag, pas de RBAC ; les tables `chat_sessions` et `transcript_entries` vivent dans le schéma core et restent inertes).

## Surfaces

| Surface        | Contenu                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.` (backend)  | `AppstrateModule` : routes `/api/orgs/:orgId/chat/*`, RBAC `chat:read/write`, flag `features.chat`, contribution OpenAPI (→ auto-exposé en MCP via le module `mcp`) |
| `./ui` (front) | `ChatPage` (plein écran, lazy-loadé par le shell derrière `features.chat` ; liste de sessions + thread)                                                             |

## Cerveau LLM

`POST /api/orgs/:orgId/chat` = une seule boucle Pi in-process : la route stocke le message et
répond `202` ; le tour écrit ses entrées dans le transcript de la conversation et diffuse le
message en cours sur `GET /api/realtime/transcript?chat_session_id=`, que le client suit :

- **Modèles** : résolus via `GET /api/models` de l'org, inference via le **llm-proxy** de la plateforme (clé injectée côté serveur, métrée) — le module ne détient aucune clé.
- **Moteur** : TOUS les modèles sont servis par le moteur Pi in-process générique du module (`src/pi-chat/`) — pas de seam par fournisseur, pas de second moteur, pas de binaire externe. Le mode de credential est résolu via les services plateforme (`resolveChatModel`) : un modèle oauth-subscription (ex. claude-code) donne à Pi le vrai token et le baseUrl du fournisseur, et pi-ai en émet nativement le request shape ; un modèle par clé API donne à Pi une clé inerte et une base URL llm-proxy, le vrai secret ne quittant jamais la plateforme.
- **Outils** : les méta-tools du module `mcp` (`search` / `describe` / `invoke_operation`) exposés via le MCP HTTP de l'organisation (`/api/mcp/o/:org`) — le modèle pilote la plateforme avec les permissions de l'appelant, chaque appel nommant son `space_id`.
- **Conversations** : un seul type. Une conversation appartient à l'organisation et à son auteur. Son **espace d'origine** (`chat_sessions.space_id`, nullable : l'espace sélectionné à la création, NULL depuis « Tous les espaces ») n'est pas un propriétaire : il donne l'espace par défaut d'une demande sans espace (jamais un épinglage) et l'option **limiter à cet espace** (`restricted` : la conversation agit toujours par l'endpoint MCP de l'organisation, mais le bearer du tour n'autorise que cet espace). Une conversation sans espace d'origine le reçoit seulement en étant limitée : l'espace choisi devient son origine (`PATCH …/sessions/{id}` avec `spaceId` et `restricted: true`), et l'origine ne change plus ensuite. Sans espace d'origine, une demande sans espace va à l'espace personnel de l'appelant, sinon à l'espace par défaut de l'organisation, quand le tour y agit ; le modèle ne demande que si aucun ne l'est. Une conversation n'exécute qu'un tour à la fois : un second tour pendant qu'un premier est en cours est refusé (409 `chat_turn_in_flight`). Un fichier joint depuis l'ordinateur va toujours dans l'espace personnel de l'appelant (« Mon espace »), depuis tous les écrans et sans question ; cet espace n'entre pas dans les espaces de la conversation, qui lit ses propres pièces jointes par son conteneur. Les espaces **touchés** (l'origine plus `chat_session_spaces`) sont un filtre (`GET …/sessions?spaceId=`) et la condition de visibilité (tous lisibles avec `chat:read`).
- **Identité** : les appels loopback portent un bearer frappé par le module, le pipeline d'auth ré-authentifie chaque saut. Les bearers frappés par le module (`src/loopback-auth.ts`, secret process-local, un tour) déclarent `principalKind: "user"` : le loopback EST l'appelant par un autre transport, donc espaces personnels et grants par principal répondent au tour du moteur exactement comme à sa requête (cf. `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §7.4).
- **Persistance** : **autoritative côté serveur**. `POST /api/orgs/:orgId/chat` est la seule route qui écrit des messages : elle stocke le message de l'utilisateur comme entrée `user` AVANT l'inférence, puis le tour écrit chaque entrée dans le transcript de la conversation (`transcript_entries`) à mesure qu'elle se fixe (`src/chat-stream.ts`) ; le transcript est le seul historique durable, chaque tour en reconstruit une session Pi en mémoire (`buildTranscriptHistory` de `@appstrate/runner-pi`, à qui `src/pi-chat/transcript-session.ts` donne ce que seul le chat connaît), et `src/persistence.ts` tient la conversation elle-même (`chat_sessions`, espaces touchés, positions de lecture, titre), indépendamment de toute connexion client — quitter la conversation en pleine génération ne perd rien. Il n'existe **aucune route d'écriture de message côté client** : les routes `/api/orgs/:orgId/chat/sessions/*` ne font que du CRUD de session et de la LECTURE d'historique. La session est identifiée par l'id que le client frappe (`mintSessionId`) et transmet dans le corps du tour ; la ligne est créée à la volée (`ensureSession`) — pas de header dédié. Le menu `/` écrit une directive dans le texte (`:skill[nom]{name=@scope/nom}`, `:agent[titre]{name=run-…}`, syntaxe assistant-ui, `src/directives.ts`) que le composer et la bulle dessinent en pastille ; le texte reste tel que tapé, le modèle, le titre et la requête de lancement le lisent avec `/libellé`. Un tour qui lance un agent depuis le menu `/` porte une partie `data-agent-prompt` (`{ name, title }`) ; le tour la résout par `prompts/get` avant de prendre son créneau et son claim, et le texte de lancement obtenu est stocké dans la partie `agent_launch` de l'entrée `user` (borné à 64 Ko, `src/agent-launch.ts`) : le modèle le lit à la place du texte tapé, et les tours suivants le relisent depuis le transcript stocké (`src/pi-chat/transcript-session.ts`, dans un budget de 64 000 caractères, les plus récents d'abord), jamais depuis la copie du navigateur. Le menu lui-même est lu par `GET /api/orgs/:orgId/chat/commands` (`src/chat-commands.ts`). Les compétences d'une conversation sont à l'utilisateur : épinglées sans limite de nombre (`chat_sessions.pinned_skills`), injectées en entier à chaque tour dans l'ordre, dans un budget de 64 000 caractères (une épinglée qui n'y tient pas est `over_budget`), et la découverte automatique (`skill_discovery`) ; `PATCH …/sessions/{id}/skills` remplace l'ensemble, le premier tour d'une conversation le porte (`pins`, `skill_discovery`), et chaque tour écrit son verdict par compétence (`skill_status` : `injected`, `over_budget`, `unavailable`, `unreadable`). Une compétence nommée par une directive `:skill` dans un message utilisateur de l'historique du tour est injectée aussi, après les épinglées et dans le même budget, découverte active ou non (`citedSkills`, `src/message-text.ts`) : elle n'est pas épinglée, n'a pas de verdict, et une qui n'est pas injectée reçoit une ligne d'avis. Envoyer un message n'épingle rien. Une lecture de `SKILL.md` par l'assistant reste une lecture : elle n'épingle rien.
- **Fin des runs lancés** : tant que `runs.chat_end_owed` est vrai, la conversation qui a lancé un run ne connaît pas encore sa fin ; le marqueur passe à faux dans la transaction qui stocke l'entrée qui la raconte (`src/persistence.ts`) : la réponse d'un appel qui a rendu le run terminé, le `turn_end` du tour réveillé pour lui, ou son avis. Un run qui se termine sans avoir été lu **réveille** la conversation (`src/run-wake.ts`) : la plateforme ouvre par la même route un tour sans message d'utilisateur, avec les choix du dernier envoi (`chat_sessions.turn_choices` : modèle, réglages, langue, aperçu de rôle). L'événement terminal, la fin de chaque tour et un balayage périodique cherchent les fins dues. Quand un tour est refusé pour de bon, arrêté par l'utilisateur ou impossible trop longtemps, un **avis** (`src/run-notice.ts`) raconte la fin sans tour.
- **Front** : assistant-ui sur un store externe (`useExternalStoreRuntime`) alimenté par le transcript de la conversation ; chaque réponse est dessinée par le rendu partagé du Journal des runs (`ChatReply`, `@appstrate/ui/transcript`), les runs lancés compris ; liste de sessions (`thread-list`) et sélecteur de modèle (`model-select`).

## Lecture des fichiers

Le [guide utilisateur](../../docs/site/using-appstrate/chat.mdx) décrit la consultation temporaire et la conservation d’une version via un run. Les formes MCP, les limites et les droits d’accès figurent dans [l’architecture des fichiers](../../docs/architecture/FILES.md#mcp-exposure).

## Limitations connues (hors périmètre)

Le module est fonctionnel et autonome ; les points ci-dessous sont des extensions
volontairement hors périmètre, documentées pour les intégrateurs — pas du code
inachevé.

- **Citations numérotées** : non encore proposées dans l'UI.
- **Idempotence** : les routes du module ne lisent pas `Idempotency-Key` ; elles sont limitées en débit par `ctx.services.http.rateLimit`.
- **End-users** : `endUserGrantable` reste désactivé jusqu'à l'arrivée du chat embarqué B2B2C.

### Protections côté modèle

- **Redaction des liens de connexion** : dans le forwarder Pi
  (`src/pi-chat/mcp-tools.ts`), les deux canaux de payload sont redactés — le
  canal `content` (seul sérialisé vers le modèle par pi-ai) comme `details`
  (vue JSON de l'UI, jamais persistée : `chatToolResponse`,
  `src/pi-chat/tool-response.ts`, ne garde que le contenu du modèle). L'URL vivante ne survit qu'à un seul
  endroit : le champ typé `connectOffers`, que les cartes de connexion lisent
  via `readConnectOffers` (`src/connect-offer.ts`, exposé à l'UI par
  `extractAuthOffers` dans `src/ui/auth-offer.ts`) — jamais en scrapant le
  payload, qui ne contient plus que le placeholder. Un payload peut
  porter plusieurs liens — un 409 de lancement en liste un par intégration à
  connecter — et l'UI monte une carte par offre. La redaction s'applique
  aussi au replay du transcript
  (`src/pi-chat/transcript-session.ts`).
- **Politique d'index d'opérations** : `applyOperationIndexPolicy`
  (`src/operation-index.ts`), appliquée par le moteur au prompt système après
  y avoir ajouté les instructions MCP. Elle discrimine par **apiShape**, pas par
  moteur : l'index est retiré pour les fournisseurs sans cache de prompt.

## Configuration (variables d'environnement)

Ces variables sont validées par le schéma Zod du module
(`src/env.ts`, pas par `@appstrate/env`) au démarrage — une valeur invalide
bloque le boot. Toutes optionnelles :

| Variable                  | Défaut                   | Rôle                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_SELF_ORIGIN`        | `http://127.0.0.1:$PORT` | Origine loopback pour les appels in-process (`/api/models`, `/api/llm-proxy`, `/api/mcp`). **Doit rester loopback** : ces requêtes portent un bearer frappé pour l'appelant (rejeté sinon — cf. `env.ts`).                                                                                                                             |
| `CHAT_PI_MAX_CONCURRENCY` | `6`                      | Plafond de sessions de chat simultanées dans le process API. **Chaque** tour de chat réserve un slot ; à saturation la route répond 429. Un tour réveillé par la fin d'un run laisse le dernier slot libre pour un message, sauf plafond de 1. À fixer depuis une capacité mesurée avant de servir du trafic réel — cf. `docs/ENV.md`. |
