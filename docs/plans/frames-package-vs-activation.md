# Four frames, the scope in the address, and a package separated from its activation

Status: **in progress** (issue #2652). Read on `main` at `d26c0e6f1`.

## 1. The problem

- A package's page mixes what the package **is** (identity, content, files, versions) with what it
  **does in a space** (settings, connections, runs). Both sit in one « Paramètres » tab, in three
  groups: Explorer, Configuration, Définition (`lib/agent-settings-sections.ts`,
  `components/package-detail/package-settings-view.tsx`, `pages/integration-detail.tsx`).
- The actions that bear on the package itself (delete, duplicate, publish a version, download) live
  in the menu of the space page (`use-package-actions.tsx`), while what decides where the package
  goes (« Gérer l'accès… ») lives in the catalogue (`lib/catalogue-deeds.ts`).
- The catalogue and every settings page are routed pages rendered inside a dialog of at most
  1080 × 720 px (`components/overlay-frame.tsx`): too narrow for a file editor or a version diff.
- The router knows no level: one flat table (`lib/route-access.ts`), the frame inferred from a
  list of prefixes (`OVERLAY_PREFIXES`).
- The address names neither the organization nor the space. All three facts live in browser
  storage (`orgStore`, `spaceStore`, `overviewStore`), so:
  - the same link opens two different things for two readers. The costly case: an agent's
    configuration edits the organization level in « Tous les espaces » and the space level
    otherwise (`hooks/use-org-package-settings.ts`), at the same address;
  - switching organization in one tab changes the headers of the others (`api/client.ts` reads
    them from the stores);
  - three patches already carry the space through the address, each its own way: `?space=` (list
    filter, `lib/space-filter.ts`), `?enterSpace=` (a row of another space, `lib/across-spaces.ts`)
    and `?org=…&space=…` (file reader, `lib/file-link.ts`);
  - a runtime rule switches the mode off on arrival at a single-space page (`useOverviewRules`,
    `holdsOverview`).

## 2. The principle

A package is **one** organization-level object; its **activation** in a space is another.

- A fact is **edited** in exactly one place.
- Elsewhere it is **shown** read-only, with a link to the place where it is edited.

The address says **what is shown**. Storage only keeps **where the buttons lead** (last
organization, last space: what `/` opens, what the Studio tab opens).

## 3. The four frames

| Frame        | What it is for                                          | Content                                                                                         |
| ------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Instance     | Getting into the product                                | sign-in, sign-up, invitation, onboarding, claim                                                 |
| Account      | What concerns the person only, outside any organization | general preferences, appearance, security, devices                                              |
| Organization | What holds for every space                              | catalogue, package sheets, members, roles, spaces, models, proxies, OAuth, billing, « Moi ici » |
| Work         | Daily work                                              | **Chat** and **Studio**, same sidebar, same space selector                                      |

Chat and Studio stay side by side: two products of the same frame
(`components/product-tabs.tsx`). The space selector there is a filter: one space, or « Tous les
espaces ». Space settings belong to the Work frame.

No routed page is rendered in a dialog any more. Action dialogs stay (« Gérer l'accès… »,
confirmations).

Scope (the address) and frame (the chrome) are two distinct axes; a route declares both. The chat
is the case that shows it: an organization address, rendered in the Work frame.

## 4. Inventory, resource by resource

Three package types on `main`: agent, skill, integration (`CATALOGUE_KINDS`). An MCP server is not
a type: it is the source of an integration.

### 4.1 Common to every package

| Fact                               | Level        | Storage                                                          |
| ---------------------------------- | ------------ | ---------------------------------------------------------------- |
| Identity, content, files           | Organization | `packages`                                                       |
| Versions, dist-tags                | Organization | `package_versions`, `package_dist_tags`                          |
| Declared dependencies, « used by » | Organization | manifest; `findDependentPackages(orgId, …)`                      |
| Owner (home space), access         | Organization | `packages.home_space_id`, `package_shares`, `org_package_offers` |
| Active or not in a space           | Space        | `space_packages.enabled`                                         |

« Used by » is an organization fact: it is written in the agent's definition, computed over the
whole organization, and it blocks deletion whatever the space.

### 4.2 By type

| Type        | Organization                                                                                   | Space                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Agent       | definition (identity, schema, skills, integrations); default settings (`org_package_settings`) | own settings (`space_packages`: model, proxy, run size, inputs), pinned connections, schedules, runs, memory |
| Skill       | everything                                                                                     | only « active here »                                                                                         |
| Integration | definition (identity, source, auth methods), scope sets, tool list                             | connections, the space's default, pins, blocked or approved tools, connection requests                       |

### 4.3 Other resources

| Level        | Resources                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------ |
| Organization | members, invitations, role definitions, models and credentials, proxies, billing, usage    |
| Space        | runs, logs, schedules, files, memory, space members, API keys, end users and their sign-in |

### 4.4 Straddling both

- **A package's settings**: two levels by construction (`packageSettingsColumns()` in both
  tables). The organization sets a value, a space inherits or overrides it.
- **OAuth clients, connections**: created once, assigned or shared to spaces.
- **Webhooks**: organization or space level.
- **Chat**: a conversation belongs to the organization and to several spaces
  (`chat_session_spaces`, `spansSpaces`).

## 5. Addresses

### 5.1 Shape

| Frame                     | Address                                                                      | Examples                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Instance                  | no organization, except the onboarding steps of an organization just created | `/login`, `/invite/<token>`, `/onboarding/create`, `/o/tractr/onboarding/model`                     |
| Account                   | no organization                                                              | `/account/general`, `/account/appearance`, `/account/security`, `/account/devices`                  |
| Organization              | `/o/<org>/…`                                                                 | `/o/tractr/catalogue/skill`, `/o/tractr/packages/@tractr/veille`, `/o/tractr/settings/members`      |
| Organization, « Moi ici » | `/o/<org>/me/…`                                                              | `/o/tractr/me/access`, `/o/tractr/me/connections`, `/o/tractr/me/mcp-access`, `/o/tractr/me/models` |
| Work, Chat                | `/o/<org>/chat/…`                                                            | `/o/tractr/chat/<id>`                                                                               |
| Work, Studio, every space | `/o/<org>/s/all/…`                                                           | `/o/tractr/s/all/agents`, `/o/tractr/s/all/agents/@tractr/veille`                                   |
| Work, Studio, one space   | `/o/<org>/s/<space>/…`                                                       | `/o/tractr/s/spc_…/agents/@tractr/veille`, `/o/tractr/s/spc_…/settings/api-keys`                    |

- **The space is mandatory in every Studio address**; `all` stands for « Tous les espaces ».
  « Tous les espaces » is no longer a mode kept in memory: it is the value `all` of the segment.
  Switching space replaces that segment, the rest of the address does not move.
- **The frame reads in the address**: `/s/` = Studio, `/chat` = Chat, the rest of `/o/<org>/` =
  Organization.
- **Route files follow the frame**: one route table per frame (instance, account, organization,
  work), each declaring its access next to its routes.
- **One parent route for the Studio**, `/o/:org/s/:space`: its children link relatively, the frame
  reads the parameter and sets `X-Space-Id` (none under `all`).
- Every Studio page declares the scopes it accepts: lists and package pages accept `all` and a
  space; space settings accept a space only and answer 404 under `/s/all`.
- **Chat: organization address, Work frame.** A conversation has one address and renders next to
  the Studio with the same sidebar. The space selector filters the conversation list there, as
  today (`useChatFilter`): that is navigation, it stays in storage and out of the address.
- The list filter stays a query parameter, under `all` only (`/s/all/agents?space=team`,
  `?space=a,b`): it narrows an organization view, it does not enter a space.
- **Preferences split.** Four pages depend on no organization and go to the Account frame:
  general, appearance, security, devices. Four depend on one and go under `/o/<org>/me/`: my
  access (was `/org-settings/my-access`), connections, MCP access, personal models.
- **A single-space resource opened from `all`** (run, schedule, file, notification) **stays under
  `all`, without naming its space** (`/s/all/agents/@a/b/runs/<id>`). The API finds the space that
  holds it; the page takes the space from the loaded resource for its logs and its actions. The
  resource therefore has two addresses, under `all` and under its space, like a package page. This
  is the shape Sentry and Linear use.
  - Already served: a run and a notification (`GET /api/orgs/{orgId}/runs/{id}`,
    `/notifications/{id}`, `routes/cross-space-reads.ts`).
  - Added by this change: the same read for a schedule and for a file.
- **Under `all`, a package page shows the organization**: runs of every space, organization-level
  settings. The space chosen on its split buttons (« Lancer dans… », `usePageSpace`) is the target
  of an action, not content: it stays out of the address.
- `all` is a reserved word. No collision: a space id starts with `spc_`.
- Gone: `?enterSpace=`, the file reader's `?org=…&space=…`, the rule that switches the mode off,
  `overviewStore`, `pageSpaceStore` as a source of what is shown.
- `/o/:org/s/:space` mirrors the MCP API (`/api/mcp/o/:org/s/:space`).

### 5.2 Identifiers

- **Organization: its slug.** Unique, already public (it is the scope of packages, `@tractr/…`).
  The slug can be edited (`updateOrgSchema`): a rename breaks saved addresses, with no redirect
  (`docs/NO_TRANSITIONAL_CODE.md`).
- **Space: its raw id** (`spc_` + UUID). Stable across a rename, no migration. Long and unreadable:
  the accepted price. Rejected: a space slug (a column, a per-organization uniqueness, a data
  script for existing rows, and the same breakage on rename).

The client resolves slug → id in the reader's organization list; the API keeps its headers. An
address whose organization the reader does not belong to, or whose space the reader cannot enter,
answers the not-found screen.

### 5.3 Where the request scope comes from

The route is the only source of `X-Org-Id`, and of `X-Space-Id` wherever the address names a
space. Two tabs on two organizations each send their own. Storage keeps the last organization and,
per account and organization, the last Studio scope (`all` or a space id) and the last single
space: what `/`, the organization switcher and the Studio tab open, and what a button that must
pick a space offers first.

Where the address names no space (`all`, the chat, the Organization frame), a request that must
name one names it explicitly, and **what a page shows never depends on a remembered space**:

- a list reads the organization-wide endpoints;
- a single resource (run, schedule, file, notification) is found by the API, then addressed in its
  own space;
- a package page reads the package in a space derived from the package itself: the one picked on
  the page, else its home, else the reader's personal space, else the first that holds it;
- an action runs in the space its button names (`actInSpace`), which the split buttons default to
  the last single space; the chat's selector is such a target for a new conversation.

### 5.4 Old addresses

Every former address (`/agents`, `/catalogue`, `/org-settings/…`, `/workspace-settings/…`,
`/preferences/…`, `/chat/…`) answers 404. No redirect table (`docs/NO_TRANSITIONAL_CODE.md`).
`/` still sends the reader home.

### 5.5 Rejected shapes

| Shape                                                           | Why                                                                                     |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Optional space (`/o/tractr/agents` = every space)               | same shape as organization pages, the frame no longer reads; Studio pages mounted twice |
| Segment without `/s/` (`/o/tractr/all/agents`)                  | the space at the same rank as `chat`, `catalogue`, `settings`: as many words to reserve |
| Space as a query parameter                                      | lost at the first link that forgets it                                                  |
| Chat under the space segment                                    | a conversation would have as many addresses as spaces                                   |
| Run opened from `all`: enter its space                          | the selector flips on every click (GitLab, Azure DevOps shape)                          |
| Run opened from `all`: stay and name the space (`?space=spc_…`) | a parameter never to lose; no platform found does it                                    |

## 6. Target screens

### 6.1 Package sheet (Organization frame) — `/o/<org>/packages/<scope>/<name>`

One sheet per package, for the three types. It replaces the catalogue's reading sheet
(`catalogue-preview.tsx`) and receives what leaves the space page.

| Tab         | Content                                                                                                       | Comes from                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Aperçu      | what it is, what it needs, where it runs                                                                      | `catalogue-preview.tsx`                                                              |
| Définition  | agent: identity, schema, skills, integrations · skill: identity · integration: identity, source, auth methods | « Définition » group                                                                 |
| Fichiers    | tree and editor                                                                                               | « Explorer » group                                                                   |
| Versions    | publish, restore, compare; a version's detail                                                                 | « Explorer » group, `/agents/:scope/:name/:version`, `/skills/:scope/:name/:version` |
| Utilisé par | every agent of the organization that depends on it, with its spaces                                           | `usedBy` tab                                                                         |

Actions: manage access, create a version, duplicate, download, export the bundle, use in an agent,
delete (disabled while an agent depends on it: `GET /api/library` carries `used_by_agents`).
« Lancer dans… » with a choice of space, to try an agent without leaving the sheet.

### 6.2 Agent page (Work frame, Studio)

Tabs: Aperçu · Runs · Mémoire · **Configuration** (was « Paramètres »).

Configuration keeps only the group of that name: model, proxy, run size, inputs, connections,
schedules. Under `all` these sections edit the organization level, as today.

Aperçu shows the definition read-only, with « Voir le package ».

Actions: run with options, schedule, activate or deactivate here, clear runs, clear memory.

### 6.3 Skill (Work frame, Studio)

The list stays in the sidebar and shows the skills active here, with the switch and a « N agents
ici » counter. A row opens the package sheet: a skill has nothing else to set in a space, so there
is no detail page on the Studio side.

### 6.4 Integration (Work frame, Studio)

Tabs: Aperçu · Connexions · **Configuration** (authentication, access). Files, versions and
definition move to the sheet.

### 6.5 Studio sidebar

Unchanged: Tableau de bord, Fichiers, Runs · Agents, Skills, Intégrations, Planifications.

### 6.6 Getting back to work

The Organization and Account frames carry a « Retour » link to the last Work address the reader
left. Filters in the address survive; the scroll position does not.

## 7. Decisions on what the plan left open

- **Onboarding.** Creating the organization stays at `/onboarding/create`; the steps that follow
  configure that organization and name it: `/o/<org>/onboarding/{plan,model,members,done}`, in the
  Instance chrome.
- **The catalogue names no space.** Its « Ajouter » is a split button with a choice of space, the
  same control as « Lancer dans… », defaulting to the last single space.
- **Not found.** An address whose organization does not resolve answers the bare not-found screen;
  an unknown page inside an organization the reader can open answers it inside the frame.

- **A reader who reaches one space only.** `/o/<org>/s/all/…` shows what the reader reaches, with
  no special case: the lists across spaces are already graded per space by the API.
- **Space settings under `all`.** 404; the sidebar hides the entry.
- **Switching scope on a single-space resource page** (a run under one space, switched to another
  space) lands on the parent list in the new scope.

## 8. Delivery

One pull request, committed phase by phase:

1. **API.** `GET /api/library` carries `used_by_agents`; one schedule and one file read across the
   spaces of an organization.
2. **Structure.** Four frames as full pages, one route table per frame, the new addresses, the
   route as the source of the request scope. Every link and every E2E spec moves in this pass.
3. **Content.** The package sheet; the space pages lose what it receives; « Configuration ».
4. **Sweep.** E2E specs, docs, served skills, dead code, locales.

## 9. Rejected

| Idea                                      | Why                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------- |
| Take Skills out of the Studio sidebar     | the list answers « what is active here? », a space question                           |
| Rename « Intégrations » to « Connexions » | collides with the connections of the preferences                                      |
| Chat in the Organization frame            | Chat and Studio are two products of one frame; only its address is organization-level |
| Every preference under the organization   | four of them depend on no organization                                                |
| Keep the dialog, make it larger           | cramped editor, stacked dialogs                                                       |

## 10. Market references

| Question                                                | What others do                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definition above, settings below                        | GitLab (CI/CD catalog, inherited variables), HCP Terraform (private registry, variable sets), Figma (libraries enabled per team), GitHub Apps (definition / installation) |
| Frames split by level                                   | Supabase (distinct sidebars for organization and project)                                                                                                                 |
| Scope in the path, not in memory                        | PostHog retires its `@current` alias (« the project opened last »): the same request reached a different project from one call to the next                                |
| Scope as a parameter kept in session                    | Grafana (`?orgId=`): forum threads on links opened in the wrong organization                                                                                              |
| Reserved value for « everything »                       | Sentry: `project=-1` = every accessible project                                                                                                                           |
| Opaque id in the address                                | PostHog: `/project/<numeric id>`                                                                                                                                          |
| Conversation outside spaces                             | Dust: workspace-level conversation, spaces chosen per conversation                                                                                                        |
| Single-scope resource, under its scope                  | GitLab (`/group/project/issues/6`), Azure DevOps (`/{org}/{project}/_workitems/edit/{id}`)                                                                                |
| Single-scope resource, one level up                     | Sentry (`{org}.sentry.io/issues/<id>`), Linear (`/<workspace>/issue/ENG-123`)                                                                                             |
| To avoid: a special space standing for the organization | Retool (« Admin Space »), Windmill (« admins »)                                                                                                                           |
