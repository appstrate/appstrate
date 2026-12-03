# Skills in the chat

Status: **implemented** (#2357).

Implements issue #1309 (replaces #851, #1126 and #1165); the server-owned pins and their statuses
are #2356; the composer's `/` menu is #2173.

## Problem

The chat could _name_ skills but never _use_ one, and its Pi session is deliberately resource-free
(`pi-chat/resource-loader.ts`: `noSkills`), so Pi's native skill directory is not an option.

## Model

Each conversation has two skill settings on `chat_sessions`: `pinned_skills` (the user's pins, any
number) and `skill_discovery` (default `true`).

**Invariant**: a skill shown as loaded is injected in the model's context. The server is the only
source of truth for the pins; the client never infers "loaded".

**Pins** are the user's alone. Each turn injects the pinned skills in full (`SKILL.md`, front matter
included, as `<skill id uri version>` under `## Skills`, sorted by id), discovery on or off. They are
read over a listing connection carrying the CALLER's permissions, so they need the caller's
`skills:read`. A skill the assistant reads itself (`read_resource` on its `skill://` URI) serves
that turn and its text stays in the history; it pins nothing. The injected `SKILL.md`s share one
budget, `CHAT_SKILLS_CONTENT_BUDGET_CHARS` (64 000), spent in stored order; a pin that is not
active, whose read fails or that does not fit renders one notice line instead.

**Cited skills** are named by a `:skill[…]{name=…}` directive (the `/` menu's chip) in a user
message of the history the turn sends, last message included (`citedSkills`). The turn injects them
after the pins, most recent message first, each once, a pinned one not again, discovery on or off.
They are read like pins (caller connection, drafts rule, listing, digest) and spend what the pins
left of the same budget. One that is not injected renders a notice line. They get no
`skill_status` entry: verdicts are the pins'. Sending a message pins nothing.

**Discovery on**: the context lists the other skills of the turn's spaces, one line each (id,
version, URI, description), minus the pinned and injected ones; the model loads a body on demand. A turn without
`mcp:read` ∧ `skills:read` is shown no listing. **Discovery off** withholds every `skills:*` from
the turn's permissions (`turnPermissions`): `read_resource` reads only injected skills, declaring or
writing a skill is refused, and the `## Skills` section says why.

**One definition per skill.** A turn works on drafts when the caller holds `skills:write` (`turnUsesDrafts`, shared by the turn and the composer's commands): then the
catalogue and the pins take the caller's draft when there is one, otherwise the published version.

The system prompt is ONE `cache_control` block, byte-identical across turns for the same state;
changing discovery or the pins, citing a new skill, or editing an injected skill, may miss the cache
once.

**Why every turn, not once.** Claude Code and the Agent Skills loaders put an invoked skill into the
history once. A pin is re-injected from the system prompt on every turn instead: the chat's history
is bounded and summarized, so a skill injected once can fall out of it while the panel still shows
it pinned, which breaks the invariant above. The cached system block makes the repeat cost a cache
read, not new input.

**Why a citation is not a pin.** `/skill` is an explicit, one-shot invocation, as `$skill` in Codex,
`/skill` in Copilot and a slash skill in Claude Code: it loads the skill for the request that names
it, whatever discovery says (Codex keeps it with `allow_implicit_invocation: false`). Its content
follows the history: injected while the citing message is in it, gone when the history drops it.
Pinning on send would turn a one-off request into a setting the user never chose.

## Stored state

`chat_sessions` carries `skill_discovery boolean`, `pinned_skills text[]` (sorted, deduplicated, no
FK) and `skill_status jsonb`
(`{ [packageId]: { status: "injected" | "over_budget" | "unavailable" | "unreadable", chars } }`).

Every session DTO carries `skill_discovery` and `pins: [{ id, status, chars }]`, sorted by id.
`status` and `chars` are null for a pin no claimed turn has evaluated. Verdicts: `injected`;
`over_budget`; `unavailable` (in no `skills/list` of the turn's spaces); `unreadable` (a read
failed or answered malformed, a digest other than the listed one included). The turn that claims
the conversation writes them in the claim's own UPDATE, so a turn refused before the claim writes
none.

## Writes

`PATCH /api/orgs/{orgId}/chat/sessions/{id}/skills` takes `{ pins?, skill_discovery? }`, strict, at
least one field. `pins` replaces the whole set and drops the `skill_status` entries of removed pins.
It answers the session object (200), leaves `updatedAt` alone and signals the owner's other
clients. It is allowed while a turn runs and applies from the next turn.

`POST /api/orgs/{orgId}/chat` takes `pins` and `skill_discovery` only for the conversation it
creates (written by the INSERT) or an ephemeral turn; an existing conversation ignores them, as it
ignores `spaceId` and `restricted`. The claim is a compare-and-set on the origin space and the limit
alone: 409 `chat_turn_scope_changed` if they moved since the turn's read, 409 `chat_turn_in_flight`
if a live turn holds the conversation (answered first). Neither writes anything.

### Rationale

- **User-only pins**: an assistant read that pinned would add skills the user never chose, sharing
  their budget.
- **PATCH of the full set**: the client always knows what was applied (the answer is the session),
  a change needs no message, and a fresh conversation's choices ride with its first `POST`, so
  choosing creates no conversation, row or navigation.
- **`status`/`chars` on the row**: the panel reads real state from the session DTO and never
  guesses; the turn that evaluates is the one that writes.
- **Arrays, no child table**: a replace-on-write set read with the session row needs none.
- **One limit, the budget**: a count cap would refuse a sixth small skill while most of the 64 000
  characters sit unused. The budget is what the context can hold; a pin past it is kept and shown
  `over_budget`, and the panel refuses a pin whose listed size would not fit. A turn reads only the
  pins its skill listings serve, so the number of reads stays bounded by the skills the caller has.
- **One discovery switch**: `listSkills` and `resources/read` on a non-injected skill both answer to
  `skills:read`, so a separate listing-tool setting would not hold.

## UI

The skills panel and the `/` menu both read `GET /api/orgs/{orgId}/chat/commands`, whose drafts
follow the turn's rule (`skills:write`), so neither offers a definition the turn would not inject. The panel mounts
when `canPinSkills` holds (`chat:write` ∧ `skills:read`) and the session read succeeded. It has one
checkbox per skill, checked for a pin only, each row loaded or not loaded with its reason, one
footer line for changes pending until the next message, one uncheck hint, the discovery switch, and
a gauge of the 64 000-character budget (the pins plus the skills the draft cites) that warns before
a pin would exceed it. The client state is the session
DTO; realtime session updates cover the owner's other clients. An assistant `SKILL.md` read renders
in the thread as the skill's chip with an « Épingler » toggle, pressed once pinned.

## Commands

`GET /api/orgs/{orgId}/chat/commands` (`?spaceId=` reads one space) lists the skills the
conversation can pin and the agents the caller can launch, as an MCP client reads the platform
server (`skills/list`, `prompts/list`) over one connection of the caller's own. `/<skill>` writes a
skill directive into the message text, which the turn reads (see Cited skills): no backend path of
its own.

An agent launch is a `data-agent-prompt` part (`{ name, title }`) in the last user message. The
turn resolves it with `prompts/get` (the typed text as `request`) before taking the slot and the
claim and stores the instructions in the part's `data.text`, capped at 64 KB. The model reads that
text in place of the typed text. An unknown name or an oversized launch is a 400; a platform MCP
server that fails to answer is a 502. Later turns take earlier launch texts from the stored
`chat_messages` rows by message id, never from the browser's copy, most recent first within 64 000
characters, older ones becoming a stub.

## Out of scope

- Platform-provided skills the chat indexes by default, and the `unlisted` visibility that would
  keep them out of the catalogues. Each must be gated on the capability it teaches, and the
  `@appstrate` scope must be reserved at package creation first: the JSON create route accepts any
  `@scope`, so a new system id could collide with an organization package.
- Per-space default selection inherited by new sessions.
- `resolved_skill_versions` on runs and `dependency_overrides` (#1165).
