# @appstrate/module-chat

Module Appstrate : le chat conversationnel de la plateforme.

Dans la valeur par défaut de `MODULES` ; retirer `@appstrate/module-chat` de `MODULES` le désactive. Désactivé = zéro empreinte (pas de routes, pas de flag, pas de RBAC ; les tables `chat_sessions` et `transcript_entries` vivent dans le schéma core et restent inertes).

## Surfaces

| Surface        | Contenu                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.` (backend)  | `AppstrateModule` : routes `/api/orgs/:orgId/chat/*`, RBAC `chat:read/write`, flag `features.chat`, contribution OpenAPI ; la session du tableau de bord seule, hors du catalogue MCP |
| `./ui` (front) | `ChatPage` (le fil et son composer) et `ChatConversationList` (la liste des conversations), que le shell monte derrière `features.chat`                                               |

Les autres sous-chemins exportés sont listés dans `package.json` (`exports`).

## Un message est un run

`POST /api/orgs/:orgId/chat` crée un run de l'assistant de la personne et répond `202`. La plateforme y répond (`apps/api/src/services/chat-messages/`), stocke chaque entrée dans le transcript du run, qui est aussi celui de la conversation, et diffuse le message en cours sur `GET /api/realtime/transcript?chat_session_id=`, que le client suit.

Le module tient la conversation : ses routes, ses réglages, ses espaces, son écran. Il joint les messages par `ctx.services.chatMessages` (`@appstrate/core/module`) et ne contient ni boucle, ni outil, ni clé, ni jeton. La conception est dans [`docs/architecture/CHAT.md`](../../docs/architecture/CHAT.md) (« A message is a run »), l'assistant dans [`ASSISTANT.md`](../../docs/architecture/ASSISTANT.md).

## Conversations et espaces

Il n'y a qu'un type de conversation. Elle appartient à l'organisation et à son auteur.

- **Espace d'origine** (`chat_sessions.space_id`, nullable) : l'espace sélectionné à la création, `NULL` depuis « Tous les espaces ». Ce n'est pas un propriétaire : il désigne l'espace d'une demande qui n'en nomme pas. Les règles de choix sont celles du serveur MCP (l'espace personnel passe d'abord pour certains actes ; sans destination, le modèle demande).
- **Limiter à cet espace** (`restricted`) : la conversation passe toujours par le MCP de l'organisation, mais le bearer du message n'autorise que cet espace. Une conversation sans origine en reçoit une en étant limitée (`PATCH …/sessions/{id}` avec `spaceId` et `restricted: true`), et l'origine ne change plus ensuite.
- **Espaces touchés** (l'origine et `chat_session_spaces`) : un filtre de liste (`GET …/sessions?spaceId=`) et la condition de visibilité, tous devant être lisibles avec `chat:read`.
- **Un message à la fois** : la tête de la conversation (`chat_sessions.head_run_id`) est son dernier message ; un second envoi pendant qu'il court est refusé (409 `chat_turn_in_flight`).
- **Revenir en arrière** : une autre version d'un message (`replaces_turn_id`) part du message d'avant, et la tête choisit le chemin affiché (`PUT …/sessions/{id}/head`). Le modèle, la page et le flux ne lisent que ce chemin ; coût, espaces et fichiers sont ceux de la conversation (`docs/architecture/CHAT.md`, « Paths »).
- **Question de l'assistant** (`ask_user`) : le message se termine sur elle, et le suivant s'ouvre sur la réponse (`answer`), ou sur un message ordinaire.
- **Modèle** (`chat_sessions.model_id`, `generation`) : celui du dernier envoi qui en nomme un, ou d'un `PATCH`. Sans lui, celui de l'assistant, puis le défaut de l'organisation.
- **Répondre à un run** : `POST …/chat/sessions` avec `reply_to_run_id` ouvre une conversation dont la tête est un run terminé de son propre assistant.
- **Pièces jointes** : un fichier joint depuis l'ordinateur va dans l'espace personnel de l'appelant (« Mon espace »). Cet espace n'entre pas dans les espaces de la conversation, qui lit ses pièces jointes par son conteneur.

## Persistance

La persistance est **autoritative côté serveur**. `POST /api/orgs/:orgId/chat` est la seule route qui écrit des messages : les routes `…/chat/sessions/*` font le CRUD des conversations et la lecture de l'historique. Le client n'envoie jamais l'historique : chaque message le relit depuis `transcript_entries`. Quitter la conversation en pleine génération ne perd rien.

`src/persistence.ts` tient la conversation elle-même : `chat_sessions`, espaces touchés, positions de lecture. Le client frappe l'id (`mintSessionId`) et l'envoie avec le message ; la ligne est créée à la volée.

## Menu `/` et agents lancés

Le menu `/`, lu par `GET …/chat/commands`, écrit une directive dans le texte (`:skill[nom]{name=@scope/nom}`, `:agent[titre]{name=run-…}`, `@appstrate/shared-types/chat/directives`). Le composer et la bulle la dessinent en pastille ; le modèle, le titre et le lancement la lisent comme `/libellé`.

Un message qui lance un agent depuis ce menu porte une partie `data-agent-prompt` (`{ name, title }`), résolue par `prompts/get` avant que le message prenne la conversation. Le texte obtenu est stocké dans la partie `agent_launch` de l'entrée `user` (64 Ko au plus). Les messages suivants le relisent depuis le transcript, dans un budget de 64 000 caractères, les plus récents d'abord.

## Compétences d'une conversation

- **Épinglées** (`chat_sessions.pinned_skills`) : sans limite de nombre, données en entier dans le prompt système de chaque message, après celles de l'assistant, dans un budget commun de 64 000 caractères.
- **Découverte automatique** (`skill_discovery`) : désactivée, le message perd les permissions `skills:*`.
- **Écriture** : `PATCH …/sessions/{id}/skills` remplace les réglages ; le premier message d'une conversation peut les porter (`pins`, `skill_discovery`).
- **Verdict** : chaque message écrit `skill_status` par compétence (`injected`, `over_budget`, `unavailable`, `unreadable`).
- **Citation** : une compétence nommée par `:skill` est donnée avec le message qui la nomme, dans le même budget, même découverte coupée. Elle n'est ni épinglée ni jugée ; non donnée, elle reçoit une ligne d'avis.

Ni l'envoi d'un message ni la lecture d'un `SKILL.md` par l'assistant n'épingle quoi que ce soit.

## Fin des runs lancés

Un run qui se termine sans avoir été lu par la conversation qui l'a lancé **ouvre un message** de la plateforme, sans mot de la personne, avec les choix de son dernier envoi. Quand aucun message ne peut le raconter, un **avis** le fait, et dit pourquoi (`reason`). Voir « A message the platform opens » dans [`CHAT.md`](../../docs/architecture/CHAT.md).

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

## Configuration

`CHAT_PI_MAX_CONCURRENCY` (`docs/ENV.md`) borne les messages auxquels un process API répond à la fois : chacun occupe une place pendant toute sa durée, et à saturation la route répond 429. Un message ouvert par la plateforme laisse la dernière place libre, sauf plafond de 1.
