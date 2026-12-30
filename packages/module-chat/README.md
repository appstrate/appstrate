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

Une conversation avec l'assistant appartient à l'organisation et à son auteur. La liste, la lecture d'une conversation, son renommage et sa suppression servent aussi celles tenues avec un agent (`agent_conversation`), ouvertes depuis un run ou en écrivant à l'agent, que la plateforme écrit et dont l'application web dessine le fil. Le module ne connaît pas les agents proposés à une nouvelle conversation : l'hôte lui donne la ligne « À : » de la zone de saisie (`ChatPageProps.recipient`). Voir [`CHAT.md`](../../docs/architecture/CHAT.md#the-list-holds-two-kinds). La suite ne concerne que la première.

- **Espace d'origine** (`chat_sessions.space_id`, nullable) : l'espace sélectionné à la création, `NULL` depuis « Tous les espaces ». Ce n'est pas un propriétaire : il désigne l'espace d'une demande qui n'en nomme pas. Les règles de choix sont celles du serveur MCP (l'espace personnel passe d'abord pour certains actes ; sans destination, le modèle demande).
- **Limiter à cet espace** (`restricted`) : la conversation passe toujours par le MCP de l'organisation, mais le bearer du message n'autorise que cet espace. Une conversation sans origine en reçoit une en étant limitée (`PATCH …/sessions/{id}` avec `spaceId` et `restricted: true`), et l'origine ne change plus ensuite.
- **Espaces touchés** (l'origine et `chat_session_spaces`) : un filtre de liste (`GET …/sessions?spaceId=`) et la condition de visibilité, tous devant être lisibles avec `chat:read`.
- **Un message à la fois** : un second envoi pendant qu'un message court est refusé (409 `chat_turn_in_flight`).
- Les versions d'un message, les questions de l'assistant, le modèle qui répond et la réponse à un run : [`CHAT.md`](../../docs/architecture/CHAT.md#a-message-is-a-run).
- **Pièces jointes** : un fichier joint depuis l'ordinateur va dans l'espace personnel de l'appelant (« Mon espace »). Cet espace n'entre pas dans les espaces de la conversation, qui lit ses pièces jointes par son conteneur.

## Persistance

La persistance est **autoritative côté serveur**. `POST /api/orgs/:orgId/chat` est la seule route qui écrit des messages : les routes `…/chat/sessions/*` font le CRUD des conversations et la lecture de l'historique. Le client n'envoie jamais l'historique : chaque message le relit depuis `transcript_entries`. Quitter la conversation en pleine génération ne perd rien.

`src/persistence.ts` tient la conversation elle-même : `chat_sessions` et espaces touchés. Le client frappe l'id (`mintSessionId`) et l'envoie avec le message ; la ligne est créée à la volée.

## Menu `/` et agents lancés

Le menu `/`, lu par `GET …/chat/commands`, écrit une directive dans le texte (`:skill[nom]{name=@scope/nom}`, `:agent[titre]{name=run-…}`, `@appstrate/shared-types/chat/directives`). Le composer et la bulle la dessinent en pastille ; le modèle, le titre et le lancement la lisent comme `/libellé`.

Un message qui lance un agent depuis ce menu porte une partie `data-agent-prompt` (`{ name, title }`), résolue par `prompts/get` avant que le message prenne la conversation. Le texte obtenu est stocké dans la partie `agent_launch` de l'entrée `user` (64 Ko au plus). Les messages suivants le relisent depuis le transcript, dans un budget de 64 000 caractères, les plus récents d'abord.

La réponse donnée sur la carte d'une question part dans `answer` (`{ runId, answers | skipped }`), à la place d'un message ; `runId` est le run qui a demandé, un message de l'assistant ou un agent. Celle à un agent est stockée en `agent_answer` et lui est donnée telle quelle, sans passer par le modèle ; si l'agent ne peut pas repartir, l'envoi est refusé et la question reste ouverte : [`CHAT.md`](../../docs/architecture/CHAT.md#an-agent-that-asks).

## Compétences d'une conversation

Les règles (épingles, découverte, citation) sont dans [`CHAT.md`](../../docs/architecture/CHAT.md#skills). Le budget commun est de 64 000 caractères (`CHAT_SKILLS_CONTENT_BUDGET_CHARS`).

- **Écriture** : `PATCH …/sessions/{id}/skills` remplace les réglages ; le premier message d'une conversation peut les porter (`pins`, `skill_discovery`).
- **Verdict** : chaque message écrit `skill_status` par compétence (`injected`, `over_budget`, `unavailable`, `unreadable`).
- **Citation** : une compétence nommée par `:skill` compte dans le même budget et n'a pas de verdict ; non donnée, elle reçoit une ligne d'avis.

## Front

assistant-ui sur un store externe (`useExternalStoreRuntime`) alimenté par le transcript de la conversation. Chaque réponse est dessinée par le rendu partagé du Journal des runs (`ChatReply`, `@appstrate/ui/transcript`), runs lancés compris.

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
