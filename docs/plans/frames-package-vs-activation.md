# Four frames, the scope in the address, and a package separated from its activation

Status: **implemented** (issue #2652).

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
  - a runtime rule switches « Tous les espaces » off on arrival at a single-space page (`useOverviewRules`,
    `holdsOverview`).

## 2. The principle

A package is **one** organization-level object; its **activation** in a space is another.

- A fact is **edited** in exactly one place.
- Elsewhere it is **shown** read-only, with a link to the place where it is edited.

The address says **what is shown**. Storage only keeps defaults that show nothing (last
organization, last scope: what `/` and `/o/<org>` open; last space: §5.3).

## 3. The four frames

The four frames are four levels, and each level is one shell (`apps/web/src/shells/`), mounted once
by the level's route table as the layout of every route it declares: the level is the address,
nothing else (`routes/test/shell-coherence.test.tsx`). All four draw one header (`ShellHeader`):
trail, page slots, the bell when the address names an organization.

| Level (shell) | What it is for                                          | Content                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instance      | Getting into the product                                | sign-in, sign-up, invitation, the e-mail check, claim, the welcome, « Nouvelle organisation », the wait for an invitation, `/`, an unknown address; no left column, the brand leads the header                |
| Account       | What concerns the person only, outside any organization | general preferences, appearance, security, the person's connections and apps, across every organization                                                                                                       |
| Organization  | What holds for every space                              | three layouts: the Catalogue (catalogue, package sheets), the Settings (members, roles, spaces, models, proxies, OAuth, billing, then « Moi ici ») and the onboarding's steps of an organization just created |
| Work          | Daily work                                              | **Chat** and **Studio**, same sidebar, same space selector                                                                                                                                                    |

Chat and Studio stay side by side: two products of the same frame
(`components/product-tabs.tsx`). The space selector there picks the space segment of the address,
for both: one space, or « Tous les espaces » (`all`). A space's settings belong to the Work frame:
a third group of the Studio sidebar, « Espace de travail » (Général, Membres, Clés API, Webhooks, Utilisateurs finaux), present only
when one space is selected and absent under « Tous les espaces ».

The Organization frame draws three layouts. Two are reached from their own entry of the Work
sidebar: the Catalogue (« Catalogue »: agents, skills, integrations, and each package's sheet) and
the Settings (« Paramètres »: the organization's settings, then « Moi ici », the reader's own pages
in this organization). The third is the onboarding's steps, once the organization exists.

A page lives under `/o/<org>` only if what it shows is that organization's. What the person holds
across organizations (their connections, their CLI sessions and MCP clients) lives in the Account
frame, even when it is reached from an organization.

No routed page is rendered in a dialog. Action dialogs stay (« Gérer l'accès… »,
confirmations).

Scope (the address) and frame (the chrome) are two distinct axes; a route declares both. The
Studio and the chat share the Work frame and the scope segment `/s/<all|space>`; the catalogue,
the settings and « Moi ici » are organization addresses, in the Organization frame.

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

| Frame                     | Address                      | Examples                                                                                       |
| ------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| Instance                  | no organization              | `/login`, `/invite/<token>`, `/onboarding/create`, `/onboarding/waiting`                       |
| Account                   | no organization              | `/account/general`, `/account/security`, `/account/connections`, `/account/devices`            |
| Organization              | `/o/<org>/…`                 | `/o/tractr/catalogue/skill`, `/o/tractr/packages/@tractr/veille`, `/o/tractr/settings/members` |
| Organization, onboarding  | `/o/<org>/onboarding/<step>` | `/o/tractr/onboarding/model`, `/o/tractr/onboarding/done`                                      |
| Organization, « Moi ici » | `/o/<org>/me/…`              | `/o/tractr/me/access`, `/o/tractr/me/apps`, `/o/tractr/me/models`                              |
| Work, Chat                | `/o/<org>/s/<space>/chat/…`  | `/o/tractr/s/all/chat`, `/o/tractr/s/spc_…/chat/<id>`                                          |
| Work, Studio, every space | `/o/<org>/s/all/…`           | `/o/tractr/s/all/agents`, `/o/tractr/s/all/agents/@tractr/veille`                              |
| Work, Studio, one space   | `/o/<org>/s/<space>/…`       | `/o/tractr/s/spc_…/agents/@tractr/veille`, `/o/tractr/s/spc_…/settings/api-keys`               |

- **The space is mandatory in every Studio address**; `all` stands for « Tous les espaces ».
  « Tous les espaces » is no longer a mode kept in memory: it is the value `all` of the segment.
  Switching space replaces that segment, the rest of the address does not move.
- **Studio addresses are built absolute**, never relative to the current route: `studioPath(scope,
rest)` (`apps/web/src/lib/addresses.ts`), or `useStudioPath()` for the page's own scope, for
  three reasons: many links to a Studio page are drawn outside the Studio's routes (the Organization frame, a package sheet, the chat, the bell, a
  toast), where no Studio route is there to resolve against; a link often names another space than
  the page's (a row of « Tous les espaces » opened in its own space, « Lancer dans… »), which is the
  space segment replaced, not a path below the current one; and the routes are nested `<Routes>`
  under splat layouts, where a relative path resolves against whichever layout matched, so the same
  link would change meaning with the page it sits on. `StudioRest` types the part after the space,
  so a misspelt page fails to compile.
- **The frame reads in the address**: `/s/<space>/chat` = Chat, the rest of `/s/` = Studio, the
  rest of `/o/<org>/` = Organization.
- **Route files follow the frame**: one route table per frame (instance, account, organization,
  work), each declaring its access next to its routes.
- **One scope segment for the Work frame**, `/o/:org/s/:space`: the Studio's pages and the chat sit
  under it, the frame reads the parameter and sets `X-Space-Id` (none under `all`).
- Every Studio page declares the scopes it accepts: lists and package pages accept `all` and a
  space; space settings accept a space only and answer 404 under `/s/all`.
- **Chat: a page of the address's scope, Work frame**, like the Studio:
  `/o/<org>/s/<all|space>/chat[/<conversation>]`. The space filters the conversation list and is
  the origin of a new conversation; under `all` the list holds every conversation. A conversation
  opened under a space it does not belong to answers not found; one that stops belonging to it
  while open (a turn acted in other spaces only) follows to `all`, its address replaced
  (`chatScopeOutcome`, `lib/scope-switch.ts`). The chat keeps no space of its own in state.
- The list filter stays a query parameter, under `all` only (`/s/all/agents?space=team`,
  `?space=a,b`): it narrows an organization view, it does not enter a space.
- **Preferences split.** Five pages depend on no organization and live in the Account frame:
  general, appearance, security, my connections (`/account/connections`: every connection the
  person owns, in all organizations) and the person's apps (`/account/devices`: CLI and GitHub
  Action sessions, which belong to no organization, and the MCP clients of every organization).
  Three depend on one and live under `/o/<org>/me/`: my access, apps (one page: how to connect an
  MCP client, the clients the reader authorized here, and, for a holder of `access-grants:read`,
  every member's; it links to the account's apps), personal models. « Mon accès » is reached
  there only (« Paramètres › Moi ici »): the organization and space switcher no longer carries it.
- **A single-space resource opened from `all`** (run, schedule, file, notification) **stays under
  `all`, without naming its space** (`/s/all/agents/@a/b/runs/<id>`). The API finds the space that
  holds it; the page takes the space from the loaded resource for its logs and its actions. The
  resource therefore has two addresses, under `all` and under its space, like a package page. This
  is the shape Sentry and Linear use.
  - Already served: a run and a notification (`GET /api/orgs/{orgId}/runs/{id}`,
    `/notifications/{id}`, `routes/cross-space-reads.ts`).
  - Added by this change: the same read for a schedule and for a file.
- **Under `all`, a package page shows the organization**: runs of every space, organization-level
  settings. The space picked on its split buttons (« Lancer dans… », `usePageSpace`) stays out of
  the address: it is the target of the page's actions and, where it holds the package, the space
  the page reads it in (§5.3).
- `all` is a reserved word. No collision: a space id starts with `spc_`.
- Gone: `?enterSpace=`, the file reader's `?org=…&space=…`, the rule that switches « Tous les espaces » off,
  `overviewStore`, a remembered space as a source of what is shown. `pageSpaceStore` keeps only
  the pick made on the open page (in memory, tied to its address, lost on reload), which §5.3
  reads.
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
space. The remembered scope only picks which address `/o/<org>` opens (the chat or the Studio, in
that scope). The last single space picks neither what a page shows nor where a button acts: under
« Tous les espaces » it is the space the run stream listens in, and the one the role preview
offers first.

Where the address names no space (`all`, the Organization frame), a request that must
name one names it explicitly, and **what a page shows never depends on a remembered space**:

- a list reads the organization-wide endpoints;
- a single resource (run, schedule, file, notification) is found by the API, then addressed in its
  own space;
- a package page reads the package in a space derived from the package itself: the one picked on
  the page (`pageSpaceStore`, that page's pick only), else its home, else the reader's personal
  space, else the first that holds it, among the spaces holding it that the reader enters
  (`usePackageReadSpace`). Its split buttons act in the same pick, else that read space, else the
  personal space, among the spaces where the reader may act (`usePageSpace`): one pick, so the
  page acts where it reads whenever the reader may act there;
- an action runs in the space its button names: the action is handed that space and every request
  it sends names it (`X-Space-Id`), the address staying where it is; nothing holds it for the
  requests that follow. A split button (« Lancer », « Actions ») starts from the space picked on
  the page, else the space the page reads in (on a package sheet, the package's home), else the
  reader's personal space; never from the last single space. A new conversation takes the space
  of its address as its origin.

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
| Chat at the organization level (`/o/<org>/chat`)                | its space filter would live in storage, out of the address the Studio already names     |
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

Tabs: Aperçu · Runs · Mémoire · **Configuration**.

Configuration holds what is set in a space: model, proxy, run size, inputs, connections,
schedules. A section with nothing to configure is not shown: connections when the agent declares
no integration, inputs when it declares no input. Under `all` these sections edit the organization
level.

Aperçu shows the definition read-only, with « Voir le package ».

Actions: « Voir le package », then run with options, schedule, activate or deactivate here, clear
runs, clear memory. Every package's Studio page opens its menu with « Voir le package ».

### 6.3 Skill (Work frame, Studio)

The list stays in the sidebar and shows the skills active here, with the switch. A row opens the skill's Studio page, `/o/:org/s/:space/skills/:scope/:name`, as an
agent's or an integration's row opens theirs; under `all` it reads the skill in the space derived
from it (§5.3).

The header is the other package pages': the id chip to the sheet, « dans ‹ espaces › », and an
Actions menu holding « Voir le package » and « Activer » / « Désactiver » in the read space (under
`all`, the page's space, split as on the other pages). A space holds nothing else about a skill,
so the page has one tab, Aperçu, drawn as a tab so the bar always names where the page is:

- **Définition**, read-only: the description and « Voir le package ».
- **Disponibilité**: whether the space runs it, and what that means — an active skill is offered to
  the space's chat (pinned or discovered) and to the MCP clients connected to it; an agent
  declaring it carries it into its runs either way. Under `all`, the spaces it is active in.

No configuration, runs or memory, and no list of agents: which agents declare a skill is a fact of
their definitions, at the organization level, and activating the skill in a space does not change
it, so it stays on the sheet (« Utilisé par »). Files, versions and access stay on the sheet too.

### 6.4 Integration (Work frame, Studio)

Tabs: Aperçu · Connexions · **Configuration** (authentication, access, and « Outils », the
review of its tools, for an integration whose tools are reviewed). Files, versions and definition
move to the sheet. The header's one deed adds a connection where the integration is active, else
switches it on; its Actions menu holds « Voir le package ».

### 6.5 Studio sidebar

Tableau de bord, Fichiers, Runs · Agents, Skills, Intégrations, Planifications · Espace de
travail (Général, Membres, Clés API, Webhooks, Utilisateurs finaux), the last group only when one
space is selected.

### 6.6 Getting back to work

The Organization and Account frames carry a « Retour » link to the last Work address the reader
left. Filters in the address survive; the scroll position does not.

## 7. Decisions on what the plan left open

- **Onboarding.** Creating the organization stays at `/onboarding/create`, in the Instance shell;
  the steps that follow configure that organization and name it:
  `/o/<org>/onboarding/{plan,model,members,done}`, Organization addresses drawn in the Organization
  shell, the steps as its rail's group.
- **The catalogue names no space.** It has no « Ajouter » split button: a card offers « Gérer
  l'accès… », where the reader says which spaces get the package. Activating a selection in bulk
  starts with no space chosen, and picks the only candidate space when there is no choice to make.
- **Not found.** Said in the shell of the address's level: an unknown page inside an organization
  the reader can open answers it in the Organization or Work shell, an unknown `/account/…` in the
  Account shell, any other address in the Instance shell, which also says it for an address whose
  organization does not resolve (no organization is there to draw a shell around it).

- **A reader who reaches one space only.** `/o/<org>/s/all/…` shows what the reader reaches, with
  no special case: the lists across spaces are already graded per space by the API.
- **Space settings under `all`.** 404; the sidebar draws no « Espace de travail » group.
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

| Idea                                      | Why                                                                    |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| Take Skills out of the Studio sidebar     | the list answers « what is active here? », a space question            |
| Rename « Intégrations » to « Connexions » | collides with the connections of the preferences                       |
| Chat in the Organization frame            | Chat and Studio are two products of one frame, under one scope segment |
| Every preference under the organization   | five of them depend on no organization                                 |
| Keep the dialog, make it larger           | cramped editor, stacked dialogs                                        |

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
