# Frontend (`@appstrate/web`)

Conventions for `apps/web` and `packages/ui`. Root guide: `../../AGENTS.md`.

**Before building or changing a screen, a dialog or a setting, read `DESIGN_SYSTEM.md`** (next to
this file): which component answers which need, and the rules every screen follows.

| You are                             | Read                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Calling the API, caching an answer  | [Data: the typed client](#data-the-typed-client), [React Query keys](#react-query-keys) |
| Keeping a screen current            | [Live updates](#live-updates)                                                           |
| Showing an error or a loading state | [Errors and failures](#errors-and-failures), [Components](#components-and-layout)       |
| Writing a test                      | [Tests](#tests)                                                                         |

## Running it

The API serves the built app, and injects the runtime feature flags: use that standard development
entry point to test chat, social sign-in or other gated modules with their configured flags.

For hot module replacement, run the API with `TRUSTED_ORIGINS=http://localhost:5173`, run
`bun run dev:hmr` from `apps/web` and open port 5173. Vite proxies `/api` to
`http://localhost:3000`; set `VITE_API_ORIGIN` on the Vite process for another backend.

## Basics

- **i18n**: `i18next` + `react-i18next`. Default `fr`, supported `fr`/`en`. Namespaces
  `common`/`agents`/`settings`/`chat`/`files`. Locales in `apps/web/src/locales/{lang}/`.
- **Styling**: Tailwind 4 (`@tailwindcss/vite` + `tailwind-merge`). Single `styles.css`,
  `@import "tailwindcss"` + custom `@theme inline` dark theme. Utility classes only.
- **Auth**: Better Auth React client. The typed client's middleware (`api/client.ts`) sends
  `credentials: "include"` and, when the request does not set them, `X-Org-Id` / `X-Space-Id`. It
  reads them from the address (`lib/request-scope.ts`: the organization the address names, and the
  space a Work address names), never from storage.
- **Feature gating**: `useAppConfig()` reads `window.__APP_CONFIG__`, computed once by
  `buildAppConfig()` and injected at serve time; no API call. Core keys (`googleAuth`, `githubAuth`,
  `microsoftAuth`, `smtp`) are statically typed, module keys flow through `[key: string]: boolean` and
  default to `false`. Sidebar, routes and tabs are fully gated.
- **Browser storage**: every `localStorage` / `sessionStorage` key is declared in `LOCAL_STORAGE_KEYS`
  / `SESSION_STORAGE_KEYS` (`@appstrate/ui/local-storage`), formatted `appstrate:<zone>:<key>`. A
  `localStorage` key is read or written only through `createLocalStore`, a `sessionStorage` key through
  `storageKey(SESSION_STORAGE_KEYS.*)`. The two exceptions belong to libraries: i18next's
  `i18nextLng` and the emoji cache. A renamed key is abandoned, never read under its old name.

## Data: the typed client

**Required for new code** (`api/client.ts`): `$api.useQuery("get", "/api/end-users", { params })`,
`$api.useMutation(...)` (openapi-react-query) and raw `client.GET(...)` (openapi-fetch). All are typed
against `api/schema.d.ts`, generated from the OpenAPI spec (`bun run generate:api`;
`verify:api-types` in `check` fails when it is stale).

- The middleware injects the org and space headers and throws `ApiError` (RFC 9457) on a non-2xx. So a
  direct `client.X()` call must try/catch: its `{ error }` branch is never populated.
- Pass the spec-declared `X-Org-Id` / `X-Space-Id` header params explicitly in queries, so the scope is
  part of the key.
- After a write, invalidate each path string separately: the list and `/{id}` differ.
- Path params keep `@`, and the `/` inside a `@scope/name` package id, literal (the client's
  `pathSerializer`): Hono's regex routes match the raw path.

| Case          | How                                                                    |
| ------------- | ---------------------------------------------------------------------- |
| List envelope | `select: (e) => e.data`                                                |
| Multipart     | `bodySerializer: () => formData`; never set `Content-Type`             |
| Blob          | `parseAs: "blob"`                                                      |
| File upload   | `api/uploads.ts`                                                       |
| Module route  | `generate:api` discovers it like any other (`use-billing.ts` is typed) |

One deliberate raw `fetch` to an API route remains: the end-user-realm OAuth token exchange in
`src/modules/oidc/lib/oidc.ts`, which must not carry the platform's `X-Org-Id` / `X-Space-Id`.

## React Query keys

**Typed reads** use `[method, path, init]`. The scope rides in `init` through `useOrgScope` /
`useOrgOnlyScope`, never an inline `X-Org-Id` / `X-Space-Id` object.

- A read the typed client cannot decode (a 404 read as `null`) takes the generated key from
  `$api.queryOptions(...).queryKey` and overrides only `queryFn`.
- A keyset-paged `useInfiniteQuery` uses `pagedQueryKey(path, { params })` + `keysetPaging`
  (`@appstrate/ui/keyset-paging`): `[method, path, "paged", init]`. A write's `[method, path]`
  invalidation reaches it, and the marker keeps it apart from a plain `$api.useQuery` on the same path.
- Versions, per-agent model and run size, and every other read are typed. Version paths vary by type
  segment: invalidate them with `invalidateVersionCaches` / `invalidateVersionInfo`.
- Outside the spec, by name: `["linked-accounts"]` (Better Auth) and
  `["integration-server-identity", …]` (a POST read).

**Positional families** are built by `lib/query-keys.ts`: the family first, then the organization and
the space.

| Family              | Key starts with                                                                 |
| ------------------- | ------------------------------------------------------------------------------- |
| Runs                | `["run", …]`, `["paginated-runs", …]`, `["run-tree", …]`, `["run-exchange", …]` |
| Packages and agents | `["packages", …]`, `["agents", …]`                                              |
| Schedules           | `["schedules"\|"schedule"\|"schedule-runs", …]`                                 |
| Agent persistence   | `["agent-persistence", …]`                                                      |

Position is what lets a run event invalidate one organization's and one space's lists by prefix (a
typed key carries its scope in the init's header). `use-global-run-sync` writes into `["run", …]`
alone and only invalidates the others. `keepsRunRows` reads the positions of `["paginated-runs", …]`:
re-key a family together with its readers.

**Changing organization** (the switcher, Back, a link: `OrgScopeGate` + `lib/cache-org.ts`):
`removeOrgScopedQueries` wipes everything except `["orgs"]` and the pending invitations before the new
organization's pages mount. A key read both in the Account shell and in a previewed organization
(`/api/me/connections`) carries the persona (`personaInit`).

## Live updates

### Change feed: a resource changed

`lib/change-feed.ts` and `hooks/use-change-feed.ts`, mounted once, in the signed-in app's frame
(`SignedInFrame`, `routes/session.tsx`). The database announces each commit's changed resources on
`GET /api/realtime/changes` (`resource_change`), to the users each table names (a connection's owner,
a notification's recipient), in the organizations they currently belong to.

The feed re-reads exactly the reads that resource moves, plus the reads naming the id, and never a
read scoped to another organization. The list is `RESOURCE_READS` (`api/resource-reads.ts`, generated
by `bun run generate:api` from `apps/api/src/openapi/resource-reads.ts`, checked against the spec).

**A write on a covered resource adds no `onSuccess` invalidation.** The server marks the response
`Appstrate-Echo: request_done`. The typed client resolves it once that request's echo and the resource
its own path names (`writeFrames`: what a writer who does not own the resource still sees) are applied
and their re-reads answered (`awaitOwnEcho`), bounded at 4 s.

- Without frames to trust (no stream, a gap, an echo that never came) it re-reads the feed's own reads,
  never every query: a POST read would wait for its own echo.
- Every cache move goes through `applyCacheEffects` (`lib/cache-effects.ts`), which never cancels a
  read in flight. One started since the change is joined; one started before it is awaited, then
  followed by one read. A deletion also prunes the answers arriving in the next minute.
- Covered today: `connection`, `notification`. A new resource type is a `RESOURCE_TABLES` entry
  server-side (with its audience), a `RESOURCE_TYPES` entry in `@appstrate/shared-types`, and its
  reads declared.

### Streams: runs, transcripts, chat

| Stream                                        | Followed by                                                 | Carries                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| One per tab: `GET /api/orgs/{orgId}/realtime` | `useGlobalRunSync`                                          | `run_update`, `chat_session_update`                                                                |
| One run's status and metrics                  | `use-realtime.ts`                                           | The run on screen                                                                                  |
| `GET /api/realtime/transcript`                | `useTranscript` (`@appstrate/ui/transcript/use-transcript`) | A run's or a conversation's entries, resuming after the last one held                              |
| The space streams (`/api/realtime/runs…`)     | The connect waiters (not the cache)                         | Also `run_metric`, `connection_update`, filtered server-side to the actor (`userId` / `endUserId`) |

`useGlobalRunSync`:

- gets its URL from `realtimeOrgUrl` (`@appstrate/core/realtime-url`): every space the session reads,
  whatever the address;
- patches the React Query cache directly on `run_update`, each in its own `data.spaceId`
  (`broadRunKeys(orgId, spaceId)`: that space's lists and the ones spanning spaces, never another
  space's), and invalidates the chat sessions key and the organization's runs (a list may show a
  conversation's messages, a run may be answered by one) on `chat_session_update`;
- runs in `WorkShell` (`shells/work-shell.tsx`), the one layout of both products (Studio and the chat),
  not in the Instance, Account or Organization shells: every launch leaves for the run's page in the
  Work shell (`useRunLauncher`).

The chat's launched runs follow the same frames (`lib/run-updates.ts`, handed over as
`ChatTransport.followRuns`) and open no stream of their own: a chat turn runs agents, so the chat
needs that hook. Nothing polls for runs or chat.

The server ends a stream when the caller's grants or session may have moved, or when it lost
notifications. The client reconnects after the stream's `retry:` (or a `429`'s `Retry-After`,
`streamBackoff().atLeast`) and reconciles the gap (`trackStreamGaps`).

A background tab keeps its streams. `followSseStream` reopens one that heard nothing for 75 s (the
server pings every 30 s). When the tab is shown again or the network comes back, it checks that at
once, and cuts a wait in progress down to the delay the server asked for. That is what catches a tab
up, not `refetchOnWindowFocus`, which stays off by default.

**Every stream is followed by `followSseStream`** (`@appstrate/ui/sse-reconnect`), the per-run one and
the chat module's included: `fetch()` + `ReadableStream`, not `EventSource`. **Do not convert it**:
`EventSource` closes for good on a refusal at reconnection (a `429` past the stream cap) and
reconnects on Safari's own schedule.

## Errors and failures

**Never print `err.message`**: for an `ApiError` it is the server's English `detail`. Use one of the
three entry points of `lib/mutation-error.ts`:

| Where the error shows | Use                                    |
| --------------------- | -------------------------------------- |
| An inline slot        | `errorMessage(err)`                    |
| A panel               | `<ErrorState error={err} />`           |
| A toast               | `toastError(err)` or `onMutationError` |

A refusal is named by its `code`: `apiError.<code>` in `locales/{fr,en}/common.json`
(`<code>_nofield` when the code is also emitted without a field). One sentence per code. It ends with
`{{message}}` when the server's detail carries a value the lead lacks, not when it restates the lead.
`lib/test/api-error-codes.test.ts` fails on an API code without a sentence. oxlint bans importing
`getErrorMessage` in `apps/web/src`; direct `.message` reads are held by review.

**Failures are never silent** (`lib/query-client.ts`, `lib/stale-authority.ts`):

- The mutation cache toasts every failed mutation through `onMutationError`. Add neither
  `onError: onMutationError` to a hook nor a generic `toast.error(getErrorMessage(err))` at a call
  site.
- The only opt-out is `meta: { errorHandledByCaller: true }`, for a background write or a mutation
  whose callers all render the failure differently (form `setError`, inline result). An `onError` is
  not an opt-out, and a 403 `forbidden` is toasted even when opted out (double display accepted).
- Queries do not retry a 4xx (408 and 429 excepted).
- On the typed client a 401 checks the session, and a 403 or 404 re-reads the org and space listings.
  Raw `fetch` callers (SSE streams) are outside this.
- The chat module reaches the API through the injected `ChatTransport.request` (`chatTransport` in
  `modules/chat/use-chat-runtime.ts`, built on `fetchOrThrow` in `api/client.ts`): its failures are
  `ApiError`s like any other, and it shares the typed keys of `/api/models` and
  `/api/integrations/{packageId}` with the shell.
- `<ConfirmModal>` accepts one confirmation at a time and closes itself on a refusal
  (`keepOpenOnRefusal` when it shows the refusal inline): no per-dialog close in `onError`.
- A detail page renders an unreadable resource with `<ResourceErrorState error={error} />`, never a
  silent redirect.
- In `apps/web`, clipboard writes go through `useCopyToClipboard`.

## Components and layout

- **Dialogs** use `<Modal>`, never a raw overlay.
- **Page states**: `<ErrorState>` / `<EmptyState>` from `page-states.tsx` and the in-page skeletons of
  `loading-skeletons.tsx`, never a centred spinner. A structure change updates every skeleton standing
  for it in the same change (`DESIGN_SYSTEM.md` §1 "A structure change updates its skeletons").
- **JSON-Schema forms** use `<SchemaForm>` (`@appstrate/ui/schema-form`), imported through
  `LazySchemaForm` (`components/lazy-schema-form.tsx`) so RJSF and AJV stay out of the entry chunk. It
  gives the form its labels and what its file fields have of the page (`useFileHost`): a caller passes
  neither.
- **Files a person chooses**: whether a place takes one, the sentence of a refusal, the picker and the
  chip are in `packages/ui/src/files/`, once for a form's file field, the message box and the import
  dialog. An icon and the files of a package follow rules of their own, and open the same picker.
- **Phone and desktop** (`apps/web`, `packages/ui`, the chat module): the same information and the same
  actions on every format, under the same words.
  - Width (`md`) decides the container: a popover or a dropdown from `md` up, a bottom sheet below. The
    primitives decide it once (`DropdownMenu`, `Popover` in `packages/ui`, drawn with
    `SheetMenuContent` from `packages/ui/src/components/sheet-menu.tsx`); a call site never picks it.
  - The pointer (the `desktop-pointer:` variant) decides the interaction: actions revealed by hover
    with a mouse, always visible 44-48 px targets on touch.

## Tests

Run `bun test` from `apps/web`: from the root, the `bunfig.toml` preload would start the Docker
services. There is no browser DOM.

- Components render through `src/test/render.tsx` (`renderToStaticMarkup` + providers; seed
  `$api.useQuery` keys `[method, path, init]` on a `QueryClient`).
- For what a static render cannot reach (presses, typing, reads that answer), `src/test/mount-node.tsx`
  mounts the component on a plain document.
- Portals (`<Modal>`) render nothing in a static render, so a form lives in a body component that
  returns the `<form>`, and the modal owns the chrome.
- Any code that builds a request body the SPA sends is a pure function under `lib/`, with a test that
  pins the emitted payload. The typed client checks shapes, not values: a client-only sentinel like
  `"__custom__"` type-checks and still gets a 400.

## Rules of React (static gate)

`apps/web` and `packages/ui` lint with the `react` rules of oxlint (`oxlint.config.ts`): the React
Compiler static rules (`purity`, `set-state-in-render` / `set-state-in-effect`, `immutability`,
`refs`, `static-components`, `preserve-manual-memoization`, …) on top of the core hooks rules. They
catch the violations that cause useless re-renders and fragile components.

`bun run check` enforces them, locally and in the CI lint step; there is no runtime or Playwright
harness. A violation fails the build: fix the component, don't disable the rule.
