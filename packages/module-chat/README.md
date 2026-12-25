# @appstrate/module-chat

Module Appstrate : le chat conversationnel de la plateforme.

Dans la valeur par défaut de `MODULES` ; retirer `@appstrate/module-chat` de `MODULES` le désactive. Désactivé = zéro empreinte (pas de routes, pas de flag, pas de RBAC ; les tables `chat_sessions` et `transcript_entries` vivent dans le schéma core et restent inertes).

## Surfaces

| Surface        | Contenu                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.` (backend)  | `AppstrateModule` : routes `/api/orgs/:orgId/chat/*`, RBAC `chat:read/write`, flag `features.chat`, contribution OpenAPI (→ auto-exposé en MCP via le module `mcp`) |
| `./ui` (front) | `ChatPage` (le fil et son composer) et `ChatConversationList` (la liste des conversations), que le shell monte derrière `features.chat`                             |

Les autres sous-chemins exportés sont listés dans `package.json` (`exports`).

## Cerveau LLM

`POST /api/orgs/:orgId/chat` lance une seule boucle Pi in-process. La route stocke le message et répond `202`. Le tour écrit ensuite ses entrées dans le transcript de la conversation et diffuse le message en cours sur `GET /api/realtime/transcript?chat_session_id=`, que le client suit.

- **Modèles** : résolus via `GET /api/models` de l'org, inférence via le **llm-proxy** de la plateforme (clé injectée côté serveur, métrée). Le module ne détient aucune clé.
- **Moteur** : tous les modèles passent par le moteur Pi générique du module (`src/pi-chat/`), sans second moteur ni binaire externe. Un modèle OAuth par abonnement (ex. claude-code) donne à Pi le vrai token et le `baseUrl` du fournisseur. Un modèle par clé API lui donne une clé inerte et une base URL llm-proxy : le vrai secret ne quitte pas la plateforme.
- **Outils** : ceux du serveur MCP de l'organisation (`/api/mcp/o/:org`, dont `search`, `describe` et `invoke_operation`), avec les permissions de l'appelant. Le chat y ajoute `read_resource` et ses propres `start_run` et `continue_run` (`src/pi-chat/run-tools.ts`).
- **Identité** : les appels loopback portent un bearer frappé par le module (`src/loopback-auth.ts`, secret local au process, un tour), et le pipeline d'auth ré-authentifie chaque saut. Il déclare `principalKind: "user"` : le loopback est l'appelant par un autre transport, donc ses espaces personnels et ses grants répondent comme à sa requête (`docs/architecture/RBAC_PERMISSIONS_SPEC.md` §7.4).

## Conversations et espaces

Il n'y a qu'un type de conversation. Elle appartient à l'organisation et à son auteur.

- **Espace d'origine** (`chat_sessions.space_id`, nullable) : l'espace sélectionné à la création, `NULL` depuis « Tous les espaces ». Ce n'est pas un propriétaire : il désigne l'espace d'une demande qui n'en nomme pas. Les règles de choix sont celles du serveur MCP (l'espace personnel passe d'abord pour certains actes ; sans destination, le modèle demande).
- **Limiter à cet espace** (`restricted`) : la conversation passe toujours par le MCP de l'organisation, mais le bearer du tour n'autorise que cet espace. Une conversation sans origine en reçoit une en étant limitée (`PATCH …/sessions/{id}` avec `spaceId` et `restricted: true`), et l'origine ne change plus ensuite.
- **Espaces touchés** (l'origine et `chat_session_spaces`) : un filtre de liste (`GET …/sessions?spaceId=`) et la condition de visibilité, tous devant être lisibles avec `chat:read`.
- **Un tour à la fois** : un second tour pendant qu'un premier court est refusé (409 `chat_turn_in_flight`).
- **Pièces jointes** : un fichier joint depuis l'ordinateur va dans l'espace personnel de l'appelant (« Mon espace »). Cet espace n'entre pas dans les espaces de la conversation, qui lit ses pièces jointes par son conteneur.

## Persistance

La persistance est **autoritative côté serveur**. `POST /api/orgs/:orgId/chat` est la seule route qui écrit des messages : les routes `…/chat/sessions/*` font le CRUD des conversations et la lecture de l'historique.

1. Le message de l'utilisateur est stocké comme entrée `user` avant l'inférence.
2. Le tour écrit chaque entrée dans `transcript_entries` dès qu'elle est fixée (`src/chat-stream.ts`). Quitter la conversation en pleine génération ne perd rien.
3. Chaque tour reconstruit une session Pi en mémoire depuis ce transcript (`buildTranscriptHistory` de `@appstrate/runner-pi`, complété par `src/pi-chat/transcript-session.ts`).

`src/persistence.ts` tient la conversation elle-même : `chat_sessions`, espaces touchés, positions de lecture, titre. Le client frappe l'id (`mintSessionId`) et l'envoie dans le corps du tour ; la ligne est créée à la volée (`ensureSession`).

## Menu `/` et agents lancés

Le menu `/`, lu par `GET …/chat/commands` (`src/chat-commands.ts`), écrit une directive dans le texte (`:skill[nom]{name=@scope/nom}`, `:agent[titre]{name=run-…}`, `src/directives.ts`). Le composer et la bulle la dessinent en pastille ; le modèle, le titre et le lancement la lisent comme `/libellé`.

Un tour qui lance un agent depuis ce menu porte une partie `data-agent-prompt` (`{ name, title }`). Le tour la résout par `prompts/get` avant de prendre son créneau et son claim. Le texte obtenu est stocké dans la partie `agent_launch` de l'entrée `user` (64 Ko au plus, `src/agent-launch.ts`). Les tours suivants le relisent depuis le transcript, dans un budget de 64 000 caractères, les plus récents d'abord.

## Compétences d'une conversation

- **Épinglées** (`chat_sessions.pinned_skills`) : sans limite de nombre, injectées en entier à chaque tour, dans un budget de 64 000 caractères.
- **Découverte automatique** (`skill_discovery`) : désactivée, le tour perd les permissions `skills:*`.
- **Écriture** : `PATCH …/sessions/{id}/skills` remplace les réglages ; le premier tour d'une conversation peut les porter (`pins`, `skill_discovery`).
- **Verdict** : chaque tour écrit `skill_status` par compétence (`injected`, `over_budget`, `unavailable`, `unreadable`).
- **Citation** : une compétence nommée par `:skill` dans un message de l'historique est injectée après les épinglées, dans le même budget, même découverte coupée (`citedSkills`, `src/message-text.ts`). Elle n'est ni épinglée ni jugée ; non injectée, elle reçoit une ligne d'avis.

Ni l'envoi d'un message ni la lecture d'un `SKILL.md` par l'assistant n'épingle quoi que ce soit.

## Fin des runs lancés

Tant que `runs.chat_end_owed` est vrai, la conversation qui a lancé un run ne connaît pas encore sa fin. Le marqueur passe à faux dans la transaction qui stocke l'entrée qui la raconte : la réponse d'un appel qui a rendu le run terminé, le `turn_end` du tour réveillé pour lui, ou son avis.

Un run qui se termine sans avoir été lu **réveille** la conversation (`src/run-wake.ts`). La plateforme ouvre par la même route un tour sans message d'utilisateur, avec les choix du dernier envoi (`chat_sessions.turn_choices` : modèle, réglages, modèle des runs ponctuels, contexte de tous les espaces, langue, aperçu de rôle). L'événement terminal, la fin de chaque tour et un balayage périodique cherchent les fins dues.

Un **avis** (`src/run-notice.ts`) raconte la fin sans tour quand le tour est refusé pour de bon, arrêté par l'utilisateur, impossible trop longtemps, ou que la limite de tours réveillés d'affilée est atteinte.

## Front

assistant-ui sur un store externe (`useExternalStoreRuntime`) alimenté par le transcript de la conversation. Chaque réponse est dessinée par le rendu partagé du Journal des runs (`ChatReply`, `@appstrate/ui/transcript`), runs lancés compris. Les décisions de conception sont dans [`docs/architecture/CHAT.md`](../../docs/architecture/CHAT.md).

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

- **Redaction des liens de connexion** : dans la finition des
  résultats de la plateforme (`packages/runner-pi/src/platform-result.ts`), les deux canaux de payload sont redactés — le
  canal `content` (seul sérialisé vers le modèle par pi-ai) comme `details`
  (vue JSON de l'UI, jamais persistée : `chatToolResponse`,
  `src/pi-chat/tool-response.ts`, ne garde que le contenu du modèle). L'URL vivante ne survit qu'à un seul
  endroit : le champ typé `connectOffers`, que les cartes de connexion lisent
  via `readConnectOffers` (`@appstrate/core/connect-offer`, exposé à l'UI par
  `extractAuthOffers` dans `src/ui/auth-offer.ts`) — jamais en scrapant le
  payload, qui ne contient plus que le placeholder. Un payload peut
  porter plusieurs liens — un 409 de lancement en liste un par intégration à
  connecter — et l'UI monte une carte par offre. La redaction s'applique
  aussi au replay du transcript
  (`src/pi-chat/transcript-session.ts`).
- **Politique d'index d'opérations** : `applyOperationIndexPolicy`
  (`@appstrate/core/chat-contract`), appliquée par le moteur au prompt système après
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
