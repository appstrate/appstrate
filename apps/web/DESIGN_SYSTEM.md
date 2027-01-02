# Design system (`apps/web` + `packages/ui`)

The visual grammar of the dashboard: which component answers which need, and the rules every screen
follows. Read it **before** building or changing a screen, a dialog or a setting. When you need
something it does not cover, build it from the closest pattern here, then add one line for it below:
a pattern that lives only in code is a pattern the next agent will reinvent.

This file is the catalogue. Paths below are relative to `apps/web/src/` unless they start with
`packages/` or `e2e/`.

| You are about to                                     | Read                                    |
| ---------------------------------------------------- | --------------------------------------- |
| Pick a colour, a surface, an icon or a loading state | § 1 Foundations                         |
| Add a page, a navigation entry or a header control   | § 2 The shell                           |
| Build a detail page (header, actions, tabs)          | § 3 Page anatomy                        |
| Add a setting                                        | § 4 Settings, § 5 Choosing a value      |
| Build a form                                         | § 6 Forms                               |
| Let someone write a message                          | § 6 « The message box »                 |
| Build a list or a table                              | § 7 Collections                         |
| Show a status, an identity, a figure                 | § 8 Cards, badges, atoms                |
| Open a dialog or create an object                    | § 9 Dialogs and creation                |
| Report an error or a result                          | § 10 Feedback                           |
| Hide or refuse something by role or module           | § 11 Roles, § 14 Modules                |
| Show a file, a code editor or a transcript           | § 12 Files, editors and content         |
| Work on the chat                                     | § 13 Chat                               |
| Write text, animate, fit a phone                     | § 15 Text, § 16 Motion, § 17 Responsive |
| Hand the work over                                   | Checklist, at the end                   |

## 1. Foundations

- **Primitives are shadcn**, in `packages/ui/src/components/` (`button`, `input`, `select`,
  `popover`, `command`, `dialog`, `sheet`, `tabs`, `toggle-group`, `switch`, `checkbox`,
  `radio-group`, `field`, `alert`, `badge`, `table`, `tooltip`, `dropdown-menu`, `collapsible`,
  `skeleton`, `sidebar`, `card`, `empty`, `progress`, `alert-dialog`…) plus one local `combobox`
  (Popover + Command; the registry has none for this style). `shadcn add` overwrites `button.tsx`
  for this style: write a new primitive from `shadcn view` instead, in the local conventions. Native
  before custom: compose these, and read the shadcn source or block before drawing a filter, a table
  or a toolbar of your own.
- **Tokens** are CSS variables in `styles.css` (`@theme`). No hard-coded colour, radius or shadow:
  `bg-card`, `text-muted-foreground`, `border-border`, `text-destructive`, `text-success`,
  `text-warning`… Every screen works in light and dark.
- **Surfaces**: the page is `bg-canvas` (off-white), cards and dialogs are `bg-card` /
  `bg-background`. A field is white on the canvas and grey inside a dialog: `Input` does it by
  itself, never override its background.
- **One frame per block**: a card (`Card`, `DetailSectionCard`, a `DataTable`) is `bg-card
rounded-lg border`, with no shadow (shadows are for what floats: popovers, menus, dialogs).
  - A table draws its own card on a page, a detail tab included; inside a surface that is already
    framed (every `Modal`, a `framed` `DetailTabPanel`) it draws none, because that surface spreads
    `INTEGRATED_TABLE_SURFACE`. Never choose a table's frame at the call site.
  - A detail tab lays its content on the page: a list tab (runs, memory, connections, usage) is its
    `ListToolbar` over the list's own card, at the panel's edge; only a rail split (settings) is a
    `framed` panel. A side panel is the frame of its tabs: no card in it, `PanelSection`s one under
    the other (§13 « Context panel »). A toolbar's buttons are its 32px (`lib/toolbar-button.ts`),
    never a stock `size="sm"` beside them.
- **Grey has two values**: a static muted surface (inset, notice, header band, read-only field, code
  block) is `bg-muted/40` (insets add `rounded-lg border`); hovering a row, a list item or a card is
  `hover:bg-muted/50`, the table row's hover. A tinted surface that is itself clickable hovers to
  `bg-muted`. Buttons, menus and the org switcher keep the primitives' `accent`.
- **Icons**: `lucide-react`, `size-4` in rows and buttons. A package's manifest `icon` follows one
  grammar for every type (`@appstrate/core/appearance`): an Iconify id (`logos:slack-icon`; an
  agent's is `lucide:<name>`, drawn from the bundle), an image URL, or `emoji:<one emoji>`. Always
  render it with `PackageIcon` (`components/package-icon.tsx`, sizes `sm` / `md`, skeleton while
  loading, placeholder on failure), never as an `<img src>`.
- **Numbers that change in place** (durations, costs, counts, timers) use `tabular-nums`.
- **Loading is in-page**: the frame (shell, `PageHeader`, toolbar, tabs, section titles) draws at
  once; only what waits on a read waits, in its place and in its shape, as `Skeleton` blocks
  (`components/loading-skeletons.tsx`): `DetailPageSkeleton` (with the crumbs the address already
  gives), `ListPageSkeleton`, `SettingsSkeleton`, `FormPageSkeleton`, `DashboardSkeleton`,
  `TextSkeleton` for a panel, a modal body or a section. Collections draw their own rows.
  - Nothing is drawn from a default while its read is on its way: no `0`, no « Aucun… », no switch
    or field holding a value the server has not given (a click on it would write that default).
  - A route waits on its chunk and its permissions under the skeleton its page draws
    (`pageRoute(path, page, skeleton)`, the route tables of
    `routes/{work,organization,account}.tsx`), so nothing jumps.
  - `Spinner` (`@appstrate/ui/components/spinner`) is work in flight on a control (a button, a row
    being saved), never content on its way; no centred spinner, no « Chargement… » sentence.
  - `BootScreen` is the one exception: before the session and the organizations are known there is
    no shell to draw. A lazy shell waits under its own skeleton, drawn with the shell's real layout
    (`OrganizationShellSkeleton`, `AccountShellSkeleton` on `RailLayout`), the page's title and tabs
    already in the header.
- **A structure change updates its skeletons in the same change**: any change to a screen's
  structure (shells, sections, toolbar or footer, header lines, tabs, cards, row heights, a surface
  turning integrated) updates, in that same change, every skeleton that stands for it — the page
  skeletons of `loading-skeletons.tsx`, the per-component `*Skeleton`s, the `placeholder` props of
  `DataColumn`/`CardGrid`/`ItemList`, the route skeletons of the tables in
  `routes/{instance,account,organization,work}.tsx` and the shells' fallbacks — so the skeleton and
  the loaded page keep one shape. Review checks both; a skeleton that keeps an old layout, shadow,
  tint, radius or line is a defect of the change that left it. A detail page's skeleton draws the
  tab the address opens on (`#runs`, `#settings`…), not always the first one.

## 2. The shell

### Levels and shells

- **Four levels, chosen by the address; one shell each** (spec `docs/architecture/SPACES.md`, «
  Dashboard addresses »). The address names the level (`readAddress`, `lib/addresses.ts`, its
  `level`); each level has one route table (`routes/{instance,account,organization,work}.tsx`),
  which mounts its shell once, as the layout of every route it declares, the not-found of its
  addresses included.

  One data router, created once, mounts the tree `routes/session.tsx` builds: signed in, its session
  route draws the signed-in app; signed out, claim or the e-mail check, that state's own tree at the
  same address. `routes/test/shell-coherence.test.tsx` walks every route of those trees and fails on
  a page outside its level's shell, and on a `ROUTE_ACCESS` key not gated exactly once, by its own
  path. One address is the exception, said there: `/o/<org>` (a redirect into a space) is the Work
  table's, so switching organization keeps the Work shell and the switcher's panel. The hosted
  connect portal (`/connect`) is no page of the platform: an end user's form, drawn outside every
  shell. No routed page is drawn in a dialog: a dialog is an action (a confirmation, a share).
  - **Instance** (`shells/instance-shell.tsx`): every address that names no organization outside
    `/account` — sign-in, sign-up, password reset, magic link, claim, invitation, the e-mail check,
    the welcome, « Nouvelle organisation » and the wait for an invitation, `/`, an unknown address
    (and an `/o/<org>` naming no organization of the reader's). No left column: the header led by
    the brand (a link home), at its end the person's menu (`NavUser variant="minimal"`) or, signed
    out, the theme; the page in the narrow centred column (`NARROW_PAGE_COLUMN`).
  - **Account** (`shells/account-shell.tsx`): what concerns the person only, naming no organization:
    a rail (« Retour », the person's round tile and name, the account's sections). « Mes connexions
    » (`/account/connections`) lives here: it lists every connection the reader owns across all
    their organizations, each row judged (its pins, its shares) in its own organization's space
    listing, the rows of one integration headed by organization when several share it.
    - `?connection=<id>` (a connection's notices lead there) unfolds that connection's integration
      once, brings its row into view, focused and ringed until the focus goes elsewhere in the
      page; one the list no longer holds is said gone in a notice above it.
    - A connection to reconnect, or that a server asked more scopes of, has that one action on the
      row as a button, not in its « … » menu. A « Reconnecter » the server refuses stays in the
      menu, greyed with the reason (`accountRenewal`; the integration page's rows do the same,
      `reconnectBlockedKey`), and a dead one also gets « Créer une connexion de remplacement »
      when a space takes it.
    - The page's link into the Studio opens the organization the home would (the last one opened,
      in its last scope).
  - **Organization** (`shells/organization-shell.tsx`): every address of an organization outside a
    space, three layouts on one rail, the route picking one: the layout is declared on the tree
    (`handle.organizationLayout`, absent for the settings'), read with `useRouteHandle`.
    - The **catalogue** (`/o/<org>/catalogue/…`, `/o/<org>/packages/…`): the catalogue's kinds
      with their counts, nothing of the settings; the catalogue and a sheet take the page's width.
      Its index lands on the first kind from `md` up; on a phone it is the kinds' list, as a
      settings scope's index is its sections' (§17).
    - The **onboarding** (`/o/<org>/onboarding/<step>`): its steps as the rail's group.
    - The **settings** (`/o/<org>/settings/…`, `/o/<org>/me/…`): the organization's settings, then
      « Moi ici »; a page reads as a column.
      - « Moi ici » › « Notifications » (`/o/<org>/me/notifications`) is the reader's own history,
        over every space they reach.
      - « Applications » (`/o/<org>/me/apps`) is one page for what the reader connected to this
        organization (its MCP clients) and, for an admin, every member's (absent when neither the
        oidc module, its lists, nor the mcp module, its instructions, loads); the CLI's and GitHub
        Action's sessions name no organization, so they stay in the Account shell (« Applications
        », `/account/devices`), linked from the page.
  - **Work** (`shells/work-shell.tsx`): Studio and the chat, one sidebar, one space selector
    (`OrgSwitcher`), every address under `/o/<org>/s/<space|all>/…`, the chat's
    (`…/chat[/<conversation>]`).
    - A space's settings live here, reached from the entry « Espace » of the Studio sidebar's
      group « Réglages » (`components/nav-space-settings.tsx`; absent in the chat and when no page
      is reachable). No rail of its own (`pages/settings/space-layout.tsx`): in the settings
      column the page is titled « Réglages de l'espace » with the space's pill beside it
      (`SpaceSettingsHeading`), its entries a row of tabs under the title, an entry's own tabs a
      lighter pill row under that one; the entry is named by an `<h2>` (seen on a page under it
      only), the trail reads « Réglages de l'espace › Membres ».

  The two rail shells share their blocks (`components/rail-layout.tsx`: `RailLayout`, the rail's top
  row, the phone's « Retour »; `pages/settings/layout.tsx`: `RailGroups`, `SettingsPane`,
  `SectionListPage`) and stay two components.

  Every rail opens on one row of **the header's height** (`h-header`, one band across the rail and
  the header): « Retour » as a chevron (its accessible name « Retour »), to the last Work address,
  then the tile and the name of who the rail is about: the organization's (`orgTile`, as the
  switcher draws it), the person's (round, as the account menu draws them). No name block under it.

  **The page column** is one rule (`lib/page-column.ts`): the same gutters (`px-gutter`), top
  spacing and bottom room everywhere; `PAGE_COLUMN` (`max-w-page`) for the catalogue, a sheet and
  the Studio's pages, `NARROW_PAGE_COLUMN` (`max-w-md`) for the Instance shell's forms. Settings and
  forms narrow it from inside: the settings column (`SETTINGS_PAGE_WIDTH`,
  `components/settings/rail-shell.tsx`) sits within `PAGE_COLUMN`.

  The rail's sections are built in `pages/settings/navigation.ts` from what each route lets the
  caller reach, one group per scope. An entry may be split into tabs (`SETTINGS_TABS`,
  `lib/settings-surface.ts`; « Utilisateurs finaux »: Comptes, SSO, Moyens de connexion): each tab
  is a route with its own gate, a tab the caller cannot reach is not drawn, the entry stays while
  one tab is reachable and opens on the first.

  A settings page is drawn as a Studio collection page: the header band carries the trail alone, the
  content opens on the title (`PageHeading`, `variant="collection"`), its actions at its right. A
  space's settings carry their entries under it as a row of tabs named « Réglages de l'espace »
  (`ContentTabBar`, `href` per tab, so links activate on click, never on focus), an entry's tabs the
  lighter row under that (`CollectionTabs`), even when only one is left, so the page always names
  where it is. The skeletons read the same table (`SettingsHeadSkeleton`), a space's constant title
  drawn as is.

  **Every page publishes its trail** (`useBreadcrumb`), on all four levels, and **the header names
  the tab** from it (`useDocumentTitle` in `ShellBreadcrumb`, never a page's own call): « Catalogue
  › Agents › agent-form », « Catalogue › Agents », « Paramètres › Utilisateurs », « Moi ici › Mon
  accès », « Compte › Sécurité », « Connexion », « Configuration › Modèle IA ».

  **The role preview's banner** (`ViewAsBanner`) stands in every shell that names an organization
  (Work and Organization), on every route: at the head of the page column in Organization, above the
  page and its side panel in Work, so that an enlarged panel never covers it.

### Header

- **Four shells, one per level** (`apps/web/src/shells/`), and **one header for all four**
  (`ShellHeader`, `components/shell-header.tsx`): the leading control is the shell's (the sidebar's
  opener in Work, the brand in Instance, « Retour » on a phone in a rail shell), then the trail, the
  page's slots (`components/shell-header-slots.tsx`) and, at the end, the notification bell whenever
  the address names an organization (§ 7 « Notifications »: every space the reader reaches, whatever
  the address). It needs no `SidebarProvider`; Work's `WorkHeader` (`components/app-shell.tsx`)
  passes it the opener.
- **`AppSidebar`** is the Work shell's one sidebar for both products (it picks Studio's or the
  chat's navigation). Never copy a shell or the header: a page publishes its trail and fills the
  slots.
- **One header, one sidebar, every product and format** (`ShellHeader` and `AppSidebar`,
  `components/app-shell.tsx`). While the sidebar is off screen (a phone, a collapsed desktop) one
  control opens it (`SidebarOpener`): a burger, then the organization's avatar with the space's on
  its corner (`OrgSpaceTile`, the switcher's own, stacked, never side by side), no names; its
  accessible name says them, and it carries the unread dot of the Runs entry it hides, that of an
  invitation waiting in the switcher and, below `md`, that of the notification bell the drawer holds
  there (its accessible name counts each).
  - Then the trail (the last segment alone on a phone, or once a docked panel leaves the header
    under 576 px, after the tile of a run's agent, whose own parent leaves under 896 px for its name
    to be read, and which leaves itself under 384 px for the run's number; where it lacks room, the
    parents are cut first, never below 32 px), the page's controls and, from `md` up, the notification
    bell.
  - Below `md` the bell leaves the header for the drawer so the page's title keeps the room; the
    header never writes the organization's or the space's name either, the drawer does. Controls are
    44 px on touch.
  - In the chat the trail is the conversation's name on every format: the chat page publishes it,
    not the list, whose phone drawer is unmounted while closed.
  - The controls are the conversation's « … » then, while it is closed, the button of the context
    panel. For a writer the « … »
    is the same menu as its row (its spaces, Renommer, Supprimer); a reader's « … » opens a small
    panel listing the conversation's spaces.
- **One row, `h-header` (56 px)**, the height of the sidebar's organization row and of a side
  panel's band, so that the three rules under them make one line. On a run's page, which has no tabs,
  it is the whole header (measured in `e2e/tests/runs/runs-tree.ui.spec.ts`).
- A detail page (the agent, skill, run, schedule and integration pages of the Work shell, a package's
  sheet in the Organization shell, through `DetailBar`, `components/detail-bar.tsx`) closes the trail
  with its own title: its last entry is a `slot` (`stores/breadcrumb-store.ts`) that
  `ShellTrailContent` fills with the identity tile, the `<h1>` and its pill. Its controls take the
  **actions** slot, left of the bell, and its tabs the **tabs** slot, a second row on the band's rule
  (`HeaderTabBar`), drawn only when there is a tab to choose. All are portals: the page keeps its
  context, so the tab bar still answers the page's own `<DetailTabs>`, which therefore wraps the
  whole page, header included.
- The **lead** slot is a row under the trail for the heading of a page with no detail bar
  (`ShellPageHeading`: an onboarding step, a sign-in form).
- The header is the container `bar`: what stands in it folds with its own width, which a docked panel
  narrows, and not with the window's (`TOOLBAR_PHONE_ICON`, `BAR_SPACE`).
- The last slot, `panel`, stands beside the page and its header (`ShellPanel`, the Work shell
  alone): the page's side panel, never filled but through `SidePanel` (§13 « Context panel »).
- Outside that, the header's right end stays personal (the notification bell, from `md` up). A
  page's controls reach it only through a slot, never by drawing in it.

### Sidebar

- The sidebar head is the organisation and workspace switcher (`components/org-switcher.tsx`:
  organisations left, the workspaces of the one being explored right; a pick always ends on a
  workspace).
  - The invitations waiting for the account sit under its organisations (`SwitcherInvitations`),
    each with the role offered and who sent it, joined or declined on a click (« Refuser » first and
    quieter, as on the onboarding screens), and a dot on the closed control says there is one.
- Products are tabs (`components/product-tabs.tsx`). Navigation links are `SidebarMenuButton`s
  rendering a `Link`.
- **The foot holds no navigation**, in both products: the getting-started cards (desktop only), the
  credit gauge when it matters, then the profile (`components/nav-user.tsx`). The gauge
  (`components/sidebar-credits.tsx`) is drawn from `USAGE_WARN` (70 % of the quota,
  `lib/usage-severity.ts`), for whoever can open the billing page it links to; nothing is drawn
  below that, nor while billing loads.
- **The profile's menu has a section headed by the organization's name**, before « Compte », in both
  products (`hooks/use-organization-menu.ts`): Mon accès, Connecter une application, Catalogue,
  Paramètres, each under its page's own access rule. It is the chat's way to these pages. « Mes clés
  de modèles » stays in « Moi ici », the notifications behind the bell. The Instance shell's
  `minimal` menu names no organization and has no such section.
- The switcher's trigger shows the reader's role in the space after the space's name
  (`switcher.currentWithRole` names both to a screen reader); none in « Tous les espaces ».
- **The Studio sidebar's three groups are split by what you do, not by object type**
  (`components/nav-org.tsx`).
  - Activité is what happened: Tableau de bord, Fichiers, Runs.
  - Construire is what you configure and assemble: Agents, Skills, Intégrations, Planifications (a
    schedule is a trigger you set up, like an agent), then Catalogue, where a package is looked for;
    it opens the organization's catalogue, under its own access rule and never marked active, as it
    leaves the Work shell.
  - Réglages holds « Mon assistant » (the same page from every space, for who may write in the chat),
    « Espace » (`components/nav-space-settings.tsx`, the grid icon), then « Organisation » (the
    building), which opens the organization's settings.
  - The order is declared once there; the desktop sidebar and the phone sheet both read it. A group
    whose entries are all closed to the caller is not drawn.
- **A label that leans on its group's heading has a full accessible name**, as the heading is no
  part of its links' names; the tooltip says it too. « Espace » is « Réglages de l'espace » in a
  space (a link, its pages under a « ⋯ ») and « Réglages d'un espace » under « Tous les espaces » (a
  button opening the menu of the spaces); « Organisation » is « Paramètres de l'organisation ».
- The sidebar collapses completely (shadcn `offcanvas`, Cmd+B); the header then carries the burger.
  On a phone it is a `Sheet`. Navigation state is not duplicated: the header's trail is not drawn by
  the page, a `PageHeader` publishes its `breadcrumbs` to `stores/breadcrumb-store.ts` and
  `ShellBreadcrumb` draws them.
- **Shell bars: one width, resizable.** The Work shell's sidebar and the Account and Organization
  shells' rail are always the same width: both read `--sidebar-width`, which each shell sets on its
  root with `sidebarWidthStyle(width)` (`stores/sidebar-store.ts`).
  - The default is `SIDEBAR_WIDTH_PX` (256 px, `@appstrate/ui/components/sidebar`), capped on narrow
    windows (`min(w, max(256px, 30vw))`).
  - From `md` up, under a fine pointer, the bar's right edge is `ShellBarResizeHandle`: drag it
    (200–360 px), use ←/→ (16 px a step) or Home/End, or double-click to go back to the default. One
    width is stored per browser for every shell (`LOCAL_STORAGE_KEYS.sidebarWidth`) and read on the
    first paint. Below `md` nothing changes: the sidebar is a full-screen sheet and the rail is not
    drawn. A collapsed sidebar has no handle; collapsing is the header's trigger (⌘B), never the
    edge. Never give a bar a width of its own (`w-56`, `16rem`): read `--sidebar-width`.
- **Getting-started cards** (`components/sidebar-tips.tsx`, rules in `lib/sidebar-tips.ts`): on a
  desktop tall enough, a stack of small cards at the top of the foot, above the credit gauge and the
  profile, one first step each (title, two lines of text, a small visual, one outline button to its
  page).
  - Tall enough is 916 px in the Studio, where the whole navigation stays in view above the cards,
    and 760 px in the chat, whose list scrolls (`SHORT_WINDOW_CLASS`): an entry added to the
    navigation raises the Studio's.
  - The next card peeks above the top one; they turn every 6 s, hold still under the pointer or the
    focus, and stop once turned by hand. A card leaves when its step is done (existing API only), on
    its own page, or dismissed.

### Phone

- **The sidebar is the whole screen on a phone**: its first row is the organization switcher, as
  wide as its names with its chevrons right after them (the sidebar's width from `md` up), then at
  the row's end the notification bell (its list rises from the bottom, as every phone menu does) and
  the close button, both 44 px. Then the Chat/Studio switch and the product's navigation.
  - Following a link folds the sheet, except the Chat/Studio switch: it swaps the sheet's content
    and leaves it open (`lib/drawer-navigation.ts`), while the page behind moves to the product's
    landing (a new conversation, the Studio's dashboard), so closing it without a choice still lands
    somewhere.
  - In the chat: "Nouvelle conversation" (a left-aligned row with its icon in a round tile, like the
    conversations below) with the search as a magnifier at the end of that row, which unfolds a
    filled field (no border) under it, closed by its X or by a tap elsewhere while empty, then the
    recent conversations (one line each: the title, then the tiles of its spaces, two at most then «
    +N », named for a screen reader; the names are in the "…" panel). A row keeps its « … » on
    touch: a phone user can act on a conversation without opening it.
  - Then the foot, the same in both products: the credit gauge when it is due and the profile, whose
    menu rises as a panel with the organization's section.
- **A phone's menus rise from the bottom**, and no screen decides it: `DropdownMenu` and `Popover`
  (`packages/ui`) draw their content below `md` as a panel from the bottom (`SheetMenuContent`,
  `packages/ui/src/components/sheet-menu.tsx`, on the bottom `Sheet`), with the same open state and
  the same items; from `md` up they stay a dropdown and a popover.
  - A menu's rows are 48 px tall there, the destructive one in red and asking before it acts; a
    sub-menu is a group of rows under its trigger's words; `sheetTitle` on a `DropdownMenuContent`
    names the panel in its heading. Never choose the container by hand (`useIsMobile` + a `Sheet`):
    use the primitive.
  - The assistant's message box (§6) has all its tools behind its "+" there, and the model, which the
    field's placeholder names: no chip or tool button stays beside the field. A dot on the "+" says a
    setting is off its default (never the space limit, which is on whenever the address names a space).
  - The model panel has no tabs: one icon at the end of each model that has settings picks it and
    opens them, with a back arrow; the panel itself has a back arrow to the "+" panel it was opened
    from, and picking a model closes it.

### A package's two pages

- **A package has two pages, one per question.** Its **sheet** (Organization shell,
  `pages/package-sheet.tsx`, `/o/<org>/packages/<scope>/<name>`, a version at
  `…/versions/<version>`) holds what the package IS, whatever the space: Aperçu, Définition,
  Fichiers, Versions, Accès, Utilisé par (`SHEET_TABS`, `lib/addresses.ts`), and the deeds on the
  package as a whole (version, duplicate, download, export, use in an agent, delete). It launches
  nothing: a run acts in a space, from the Studio page. An agent whose message is required leaves at
  once too, with a warning toast: another platform might run it without asking for one.

  Its **Studio page** (Work shell) holds what it does HERE: an agent's Aperçu · Runs · Mémoire ·
  Configuration (`pages/agent-detail.tsx`), an integration's Aperçu · Connexions · Utilisation ·
  Configuration, a skill's Aperçu alone (`pages/skill-detail.tsx`: its definition, whether the space
  runs it and what that offers its chat and MCP clients; one tab still draws its bar). The agents
  declaring a skill are a fact of their definitions, not of a space: the sheet's « Utilisé par »
  lists them, then the other packages declaring it (each to its own sheet), the Studio page does
  not. Every Studio row opens the Studio page.

  **One place edits a fact**: nothing of the definition, files or versions is editable from a Studio
  page (its Aperçu shows the definition read-only with « Voir le package », and its Actions menu
  opens with « Voir le package » whatever the type), and nothing of a space is editable from the
  sheet, except each space's « Activé » switch in its « Accès » tab. Links go through `useSheetPath`
  (`hooks/use-scope.ts`, a sheet asked of `useSheetOpens`) / `usePackagePagePath`
  (`hooks/use-sheet-opens.ts`: no address, so no link, to a Studio page that does not open for the
  reader), never a hand-built path. The sheet reads the package in the space derived from it
  (`usePackageReadSpace`: the space picked on the page, else its home, else the reader's personal
  space, else the first holding it, a placement switched off included) and writes in that space
  unless a deed names another.

## 3. Page anatomy (detail pages)

Top to bottom, every detail page (agent, run, schedule, integration in the Work shell, a package's
sheet in the Organization shell). The sheet fills the same header slots through `DetailBar`
(`SheetHeader`, `components/package-sheet/sheet-header.tsx`): its trail « Catalogue › <kind> ›
<package> », its version beside the name, its actions (« Actions ») and its tabs; its page column
holds only the open tab's panel. A past version reads « / v1.2.0 » and « Lecture seule », and the name
leads back to the sheet.

### Header

- **A detail page has no `PageHeader`**: its title, pill, actions and tabs are in the shell header
  (section 2), which says which page this is and nothing more. What describes the resource is in the
  overview: a package's description (`DefinitionCard`), its id, owner, spaces and access
  (`PackageCard`). A run's page has no tabs there: it is its Journal, and what else there is to
  know of the run is in the side panel (« A run's page », §7).
  - A settings page's sub-page (a webhook) keeps the section heading and draws its tabs in the page
    with `ContentTabBar`.
- **`DetailBar`** (`components/detail-bar.tsx`): the identity tile in `icon` (28 px: `PackageIcon`,
  or `BAR_TILE_CLASS` for what is no package) of what the title names, the `title`, one pill in `badge` (a run's status, a
  sheet's version, a state other than « active in its home space »), the page's ancestors in `trail`,
  the `tabs`, and in `actions` the page's controls. `DetailBar` lays `actions` out (one row, `gap-2`),
  a thin rule between them and the bell, so a caller passes siblings and never wraps them.
  - A tile stands before the name it draws. The title of a run is its number, so its agent's tile is
    on the agent's crumb (`useAgentCrumb`, `agent` of a `BreadcrumbEntry`): « Agents / [tile] Veille /
    Run #12 ». A sub-run's title and an inline run's name the agent, and keep it.
  - The spaces of the resource follow the title only in « Tous les espaces », where the switcher names
    none; the header narrow, their tiles alone (`BAR_SPACE`). A row's page (a run, a schedule, a file)
    says the space it reads in there by itself.
  - They come in one order: the page's deed (Lancer, Relancer, Annuler, Activer, Ajouter une
    connexion), then the Actions menu.
  - Every one is `TOOLBAR_ACTION` (`lib/toolbar-button.ts`: outline, 32 px, `bg-card`) — a
    `HeaderActionButton` (`components/header-action-button.tsx`), `AgentPageButton` given that class,
    or the menu's own trigger. Never a bare `<Button size="sm">`, which is 36 px. The bar's one
    filled button (Activer) is `<HeaderActionButton primary>`; a deed's icon takes its colour from
    its own `className` (`text-primary`, `text-destructive`). Where the header has no
    room for words, a control is its icon alone (`TOOLBAR_PHONE_ICON`, `TOOLBAR_PHONE_LABEL`), its
    label still its accessible name. A run's way to the chat, beside its deeds, gives its words up
    first (`TOOLBAR_YIELDING_ICON`), under 672 px: its number and status stay read whole.
  - `DetailBarSkeleton` holds the same places: a tile, the title when a cached row names it, a block
    per pill (`badges`) and per control (`actions`).
- `PageHeading` with `variant="collection"` titles a level-one page: a list, the dashboard, a
  settings page (`SettingsPane`). Title and actions, then the toolbar at the same spacing on every
  list. `description` is a status line (the dashboard's date and running count), never an
  explanation: those belong in the content or empty state.

### Actions

- **The Actions menu** is one trigger at every width, labelled « Actions », outline `sm` with a
  chevron (`TOOLBAR_ACTION` from `lib/toolbar-button.ts`). List, settings and detail pages use
  `PageActionsMenu` (`components/page-actions-menu.tsx`; `disabled` keeps the trigger in place
  behind a `DisabledReasonTooltip`, `contentClassName` widens the menu), settings pages place it
  with `SettingsPageActions`. The package menu (`PackageActionsDropdown`) and a schedule's are items
  inside it, never a hand-built trigger. A page with no deed has no trigger.
- **The page's primary deed** sits beside it as a button, at most one per page: the `primary`
  `MenuAction` of `PageActionsMenu` / `SettingsPageActions`, drawn by `PageActionButton` (an outline
  `HeaderActionButton`) and marked `data-page-action` like the entry it replaces. It is the deed the
  page exists for: the create of a settings page (Inviter un membre, Nouvel espace, Nouveau
  webhook…), « Nouvelle planification », « Parcourir le catalogue » on an index, a schedule's
  enable/disable, a skill's « Activer ». The menu keeps the rest; a menu left empty draws no
  trigger. Upkeep (Tout marquer comme lu), destructive deeds and view settings are never the
  primary. Search, filters, columns and view changes are list controls, they never enter this menu.
- **A deed that acts in one space** (a menu entry, a header button) acts in the working space when
  one is selected. In « Tous les espaces » it is never a menu of spaces nor a split button: it acts
  at once in the only space that fits, asks in the space step (`SpaceStepDialog`, through
  `useSpaceAction` / `useSpaceStep`, § 9) when several fit, and is not offered when none fits. Build
  it with `components/space-deed.ts`, and never twice on one page: an integration's « Activer » is
  its header button, not a menu entry, and a package switched off or not placed here has it in its
  band (`PackageOffHereAlert`), never also in its menu.
  - Placing a package (activate, deactivate, remove) is not one in « Tous les espaces »: there every
    placement deed leads to the package sheet's « Accès » tab (on Studio pages one « Gérer l'accès…
    » entry), which decides every space at once: under « Toute l'organisation » it keeps the list,
    each space switched on or off there, with no add nor remove. A reader without the home's share
    acts per space: their « Retirer » withdraws that one placement (`DELETE …/shares/{spaceId}`),
    never through the access.
  - « Accès » is one place, the package sheet's tab (`components/package-sheet/sheet-access.tsx`,
    framed like « Définition », a draft with its save bar, read-only with a `RoleLimitNotice` for a
    reader holding no deed on it): every door to it (a catalogue card or row, the sheet's overview,
    the Studio's « Package » card) is a link there, never a dialog or a menu entry.
  - A Studio « Activer » that must widen the access first leads there with the working space ticked
    (`?activate=<spaceId>`, read once); switching an agent on there asks about the integrations the
    space does not run (`useActivationClosure`), as the catalogue's bulk activation does.
  - It decides the three questions in one save: its owner (a select of its current space and those
    the reader may move it to, with what the move does), who has access (« Propriétaire uniquement
    », « Toute l'organisation », « Espaces choisis ») and, on each space's row, the « Activé »
    switch.
- The catalogue (`components/org-catalogue.tsx`) is an organization page: it reads no remembered
  scope. A Découvrir card's footer draws one control, « Gérer l'accès… » (with a check when the
  package runs in a space the reader sees), the check alone for a reader who may not change the
  access, and no footer row otherwise; never a split button nor a space picker. The table's «
  Installer la sélection » asks in the install step: a single choice, each space saying what it
  receives (« Équipe Ventes · 3 sur 5 à installer »), a space with nothing to install not listed,
  and one space installs at once (`components/catalogue-bulk-activate.tsx`).

### Band and tabs

- **The band** between the header and the tabs, for a **present state that blocks and asks for an
  act** only: a model missing, a package switched off or not placed here (`PackageOffHereAlert`), a
  schedule the platform disabled. An `Alert` (`packages/ui`) — see § 8 « Notice »; its button goes
  in `action`. What _happened_ (a run's failure, an integration that lost its connection mid-run,
  files not saved) is never a band: it opens the run's overview as a `HealthCard`
  (`components/run-detail/run-warnings.tsx`). One exception: the message the run's agent sent the
  reader, which its notification opens (`?notification=<id>`), stands there in full, over the
  Journal (`RunMessageNotice`, an `info` `Alert`), for its recipient alone: its place is held while
  it is read, and a failed read says so with a retry (a 404 says nothing).
- **Tabs**: `HeaderTabBar` (`components/detail-tabs.tsx`, passed to `DetailBar` as `tabs`),
  underlined, an icon each, the tab kept in the URL hash (`useTabWithHash`,
  `hooks/use-tab-with-hash.ts`; it keeps the query string and pushes, so Back undoes a switch). The
  summary tab is `overview`, a Studio page's space settings `configuration` (« Configuration »), a
  schedule's `settings`. A tab that splits a COLLECTION (`CollectionTabs`) is `useQueryTab(name,
options)` (`hooks/use-query-tab.ts`, the first option leaves the URL, also pushed);
  `CollectionTabs` with `hrefOf` draws links when the router owns more than one param (the
  catalogue's views). When the list is wider than its container (a phone) it scrolls sideways, comes
  to the tab selected, and a fade marks each edge that hides tabs, nothing when they all fit.
  - **The same tabs for every role** (a package's « Utilisé par » included): what a role may not do
    is said inside the tab (`RoleLimitNotice`), never by removing it. A tab a type of package has no
    use for is not offered to that type, whatever the role. The agent's tab ids are `AGENT_TABS` in
    `pages/agent-detail.tsx`, the sheet's `SHEET_TABS` in `lib/addresses.ts`.

### Overview and configuration

- **The « Package » card** (`PackageCard`, `components/package-detail/package-card.tsx`) stands beside
  « Définition » at the head of every package page of the Studio, two columns from `lg`: Identifiant
  (mono, with its copy button), Propriétaire, Espaces, « Dans cet espace » (outside « Tous les
  espaces »), Type for an agent that takes a message, and Accès with « Gérer l'accès ». It is
  read-only: its arrow leads to the package's sheet, for a reader the sheet opens for
  (`useSheetOpens`). The page's « Actions » menu holds « Voir le package » and « Copier l'identifiant »
  (`usePackageEntries`), for every tab.
- **Aperçu** (a run's and a schedule's « Vue d'ensemble »): a schedule's is a grid of
  `DetailSectionCard` (`components/detail-section-card.tsx`), each with an icon, a title and, when
  it summarises a settings section, a header arrow that opens it (`headerAction`). A run's, in its
  side panel, is flat `PanelSection`s, a line between two of them, on two columns once the panel is
  wide enough (`RunSnapshotInspector`). Both draw what the agent is given with `ToldFacts`
  (`components/run-detail/run-input-facts.tsx`): the message, then the parameters. A problem the
  object carries opens the overview as a `HealthCard` (`components/health-card.tsx`; `tone`
  `blocking`, `warning` or neutral; rows are `HealthCardItem` with `HealthAction`s, badges
  `HealthIssueBadge`), with a link to where it is fixed or read. A cancelled run is a neutral one
  (« Run annulé »: who stopped it as the platform records it, and when), never a fact among the
  Exécution facts.
  - What is known only after the rest is drawn (« Arbre d’exécution », which a run without sub-runs
    lacks) comes last at every width, so its arrival moves nothing. The skeleton holds no place for
    it.
  - **« Arbre d’exécution »** (`components/run-detail/run-tree-card.tsx`): the run and every run
    below it on one timeline, each with its OWN cost, the total in the head. The bar is
    `aria-hidden`: status, level and duration are text. A name takes a second line before it is cut.
    The runs launched through MCP stand under a heading of their own, out of the count and the
    total.
  - A sub-run's trail is the runs above it, root first, instead of its agent (« Agent exécuté »
    links to that one). The panel's « Exécution » names the run that launched it, linked
    (`RunParentFact`), for a header too narrow to show the trail. A chat message's way to its
    conversation is a button of the header. « Relancer » is refused before the press,
    with its reason, when the server is sure to refuse the turn (`turnReplayRefusal`).
  - **A run served by another model than the one chosen** is told after the launch, never as a band
    (the run starts anyway): a `warning` `HealthCard` « Modèle remplacé » on the run's overview (the
    chosen model, the one that served, a link to the agent's model setting), read off the
    `model_fallback` warning step of the transcript the page already holds.
- **Configuration** (a schedule's « Paramètres »): `AgentDetailSplit`
  (`components/agent-detail/agent-detail-split.tsx`) with a `SectionRail`
  (`components/settings/section-rail.tsx`, one `RailLink` per section, a lock when the role may not
  open it) and one section at a time under `SettingsHeading` (title + one-sentence description). The
  section is chosen by a search param (`?section=`, `?scheduleSettings=`; the default section leaves
  the param out; `lib/settings-section-href.ts`) and the tab by its hash. Reference implementations:
  `components/agent-detail/agent-configuration-view.tsx`, `components/schedule-settings.tsx`. The
  sheet's Définition uses the same rail and the same param.

## 4. Settings: the control IS the setting

### Save or apply at once

- One row per setting: `SettingRow` (`components/settings/setting-row.tsx`), `variant` `field`
  (label, description, control under it), `toggle` (switch beside the label) or `action` (button
  opposite its explanation). Groups: `SettingsGroup` (same file); headings: `SettingsHeading`
  (`components/settings/settings-heading.tsx`, `level` `page` or `group`; `aside` holds the
  group's own feedback and button, `as` its rank where only the page's title stands above it).
- **One rule decides whether a change waits for Save.** Text, and values that only make sense
  together, are a draft with Save / Cancel; a single choice (a select, a switch, a radio, a file or
  an emoji picked) and a named action apply at once. Typing, leaving a field, waiting, hiding the
  page or unmounting never persists a draft.
  - Drafts: `useSettingDraft` + `ManualSave` (its `SaveBar`), one form and one write per group of
    related values (a space's name and domains, input values and locks, model and generation,
    schedule and connections, an integration's default set and mode). A single text field uses
    `InlineTextSetting` (Save or Enter, Cancel or Escape). Keep API and permission boundaries
    explicit.
  - At once: theme, language, cards/table choice, column widths and visibility, the chat's
    model/generation choices and composer switches, an agent's run size, an auth's default OAuth
    client, a space's visibility and default role, the icon and colour of an organization or a
    space, activating a package in a space, a space member's role, sharing a connection, an
    organization policy switch, and the deeds (Send, Run, Delete, Connect, Set as default). One
    whose effect reaches others asks first with a `ConfirmModal`: an organization member's owner or
    access-revoking role, closing an open space.
  - Operational state and navigation history (auth, selected org/space, sidebar, pairing recovery,
    sent messages, runs and logs) are not drafts.
- Clean forms follow refreshed data. Dirty forms preserve their edits on refetch and failure; a
  refusal is the mutation's toast. Save accepts the sent values only after success; Cancel restores
  the latest stored values. Disable editing during a write. Leaving without saving discards every
  draft the guard asked about, even where the form stays mounted; a form that edits one space's data
  is keyed by the space (`key={spaceId}`), so a draft never shows under another one.
- `useUnsavedChanges` guards navigation (a space switch is one), reload, and the changes that write
  a store with no navigation to stop: the role preview, another organization
  (`requestPersonaChange`). Leaving asks once for every dirty form; "save and leave" is offered only
  when a single form is dirty, and waits for its success.
- A rename (a row's name, a chat title) is a named action opened from a menu entry into a modal
  (`RenameModal`, `components/rename-modal.tsx`): the field opens on the current name, selected;
  Save or Enter saves and closes, a refusal leaves it open on the mutation's toast, Cancel or Escape
  closes without writing. Nothing edits a name in place.

### What a write returns

- **Every write has one return, never two.** A draft's return is its save bar: Save shows pending,
  the bar leaves on success, a refusal is the mutation's toast and the draft stays. A change applied
  at once returns with `SaveFeedback` (`components/settings/save-feedback.tsx`: Enregistrement… /
  Enregistré / Erreur d'enregistrement) in the `status` of its `SettingRow` (beside a switch, under
  a select), never next to a save bar. When one mutation writes several rows, each row reports only
  the write that carried its own key. A spinner or silence is not a return; a failure is also a
  toast. The one exception is a write whose answer is not « saved » (an email change that sends a
  confirmation): its toast says so and the row shows only the pending line.
- Package files and definitions keep their existing draft saves; publication is a separate action.
  The account's login email keeps its explicit submission and verification flow. Several settings
  backed by different endpoints are not silently combined into a partial global save.
- **Under a field: a note on the left, a control on the right.** A note is text (where the value
  comes from, why it is locked, with its `Lock` icon); a control acts (Verrouiller). `InputFieldRow`
  (`components/settings/input-field-row.tsx`). A note is shown only when it adds something (the
  agent's value only when the schedule replaces it).
- A linked object (a schedule's agent) is shown as its preview card (identity tile, name,
  description, arrow), never as a bare link.
- **What does not apply to an object is not shown**, not shown disabled: one sentence says why,
  once, where the rows would have been. A page none of whose settings applies is not drawn at all: a
  personal workspace has no Général page (its name is each reader's own words, its appearance its
  owner's, and it is always private), as it has no Membres or Clés API page. A control that stays
  visible but dead is for a right the person lacks, with its reason (section 11), not for a setting
  the object cannot have.

### Organization and space levels

- A package's settings never ask for a space: the switcher decides the level (`useSettingLevel`,
  `hooks/use-org-package-settings.ts`). In « Tous les espaces » a settings section edits the
  ORGANIZATION's value, which every space inherits (read as text without the org permission); with a
  space selected, the space's own. An integration's OAuth clients, for a reader without
  `org-integrations:configure`, are one plain sentence in « Tous les espaces », saying they are set
  in each space: no picker, no button. An integration's default connection and an agent's specific
  connections have both levels (the latter in the agent's Connexions section). An integration's tool
  review in « Tous les espaces » is the organization's own policy, not a space's decisions.
- "Inherit" is always an explicit option and names what it inherits (« Hériter (Mistral Medium) »).
  A space's model and run size name the level above them, « Hériter de l’organisation (X) », X being
  the organization's choice for the package, else its default (`inheritOptionLabel`,
  `lib/setting-level.ts`, the one source of the wording); a space's empty input reads the
  organization's value as its placeholder, and a block the organization set reads « Imposé par
  l’organisation », disabled. Overriding is acted on where it shows, under the setting.
  - In « Tous les espaces », a pill (`OverridesPill`, `components/settings/overrides-pill.tsx`, the
    one component every section uses, placed by `levelNote`,
    `components/settings/organization-value-note.tsx`): the overriding spaces' tiles and « Réécrit
    dans N espaces » (« Réservé aux administrateurs dans N espaces » for the connection block, only
    while the organization does not block). It opens a `Popover`: « Organisation : X », then each
    space with its own value named as the setting names values (« Même valeur que l’organisation »
    when equal) and « Rétablir », applied at once (the reader's click on that one space), or a quiet
    « Lecture seule » with its reason where the reader cannot configure the type (§ 11); « Rétablir
    partout » resets every space the reader may configure, after a `ConfirmModal` naming them and
    counting the read-only ones.
  - In a space setting its own: « Organisation : X · Rétablir », « (même valeur) » when equal (it
    still does not follow the organization), nothing while it inherits or, for an input, when the
    organization holds no value (`organizationValueNote`, `lib/setting-level.ts`).
  - « Rétablir » is picking the inherit option under the section's own rule: the model's draft, the
    run size at once, an input emptied in the draft. A locked input has none: a lock keeps the
    space's own value, so the field is unlocked before it is reset; in the pill its space reads «
    Verrouillé dans cet espace » and « Rétablir partout » leaves it out. The connection block has no
    such note in a space: the organization's block shows as « Imposé par l’organisation ». Under an
    input either shares the line with the author's default, cascade order.

### OAuth client and connections

- **An auth's default OAuth client** (`DefaultClientField`,
  `integration-detail/default-client-field.tsx`): two select fields above the clients table, applied
  at once with `SaveFeedback`.
  - The space's (« Client par défaut de cet espace »: its own pick, or « Automatique (client) », the
    client the server resolves without a pick, read from the list's `automatic`: the organization
    default reaching the space, else its one reaching client, else none, which an administrator must
    choose) shows only inside that space, never in « Tous les espaces »; the organization's sits in
    its own `SettingsGroup` for whoever holds `org-integrations:configure`.
  - A stored default that can no longer be chosen stays listed, disabled, under its name and «
    Indisponible », never as its id. Picking a default never moves a row of the table.
- **Choosing connections: text plus a modal, two lists of boxes.** No menu of modes.
  - the **agent's** and a **schedule's** Connexions (`IntegrationConnectionPicker`, fed by the
    readiness verdict, rules in `use-connection-picker.ts`): the cell reads what binds as text («
    web · db », « Hériter (web) », « Aucune connexion », imposed connections first behind a
    padlock), one amber line per problem, and « Modifier » opens `ConnectionPickerModal`
    (`integration-connect/connection-picker-modal.tsx`, a `FormModal`): the candidates as
    `CheckboxField`s in the order the SERVER ranked them (`scope_fit` then least privilege; the
    client never sorts them again), imposed ones ticked and disabled (« Imposée par un admin »), the
    cap (`MAX_CONNECTIONS_PER_INTEGRATION`), one line per problem with its way out (renew, upgrade
    behind a `ConfirmModal`, connect a new account). « Enregistrer » writes the ticks, « Revenir au
    choix par défaut » writes `null`, « Aucune connexion » writes `[]` (optional integration, no
    lock).
    - A closed imposed set (specific connections in « Exactement ces connexions », an enforced
      space default) is read-only with its reason, no « Modifier ». Under « Ces connexions, plus
      celles de l’utilisateur » (`additional_connections_allowed`) the UI writes the additions
      only: an imposed id is never part of an override or a member pin, and unticking every
      addition means « no addition » (`null` for the member's pin, `[]` in an override), never «
      no connection »;
  - the sets an admin imposes on an integration page (the default and the agents' specific
    connections): `ConnectionCheckboxList` (`integration-detail/connection-checkbox-list.tsx`, the
    shared connections, capped, a stored member no longer shared listed as « Connexion indisponible
    »: ticked it can be unticked, never ticked again).
    - The default (`IntegrationDefaultSection`, one editor at the reader's level) lists it beside
      its usage select (an empty set is « no default », which the select says), the set and its
      enforcement mode saved together by the section's save bar. In « Tous les espaces » it is the
      organization's (the connections shared with every team space), the team spaces setting their
      own in the overrides pill, reset through `…/default/reset`; in a team space the
      organization's reads « Hérité de l’organisation » until edited (no « choisie par
      l’utilisateur »: the space cannot leave it but by its own), and the space's own says «
      Organisation : X · Rétablir »; a personal space has its own alone. « Rétablir »
      (`OrganizationValueNote`) asks first, in a `ConfirmModal`, when the reset does more than
      restore the organization's value: the same sentence as the pill's.
    - The **specific connections per agent** (`PinManagementSection`) are a read-only `DataTable`
      (Agent, Connexions, Mode in words) whose « … » holds the agent's Connexions rows' actions
      (`pinRowActions`, below), a click on the row opening what its menu opens (`openPin`: nothing
      over a pin inherited from the organization for an agent not active in the space);
      - « Ajouter » and « Modifier » open one `FormModal`: Agent (an `OptionSelect` of the agents
        without any, fixed when editing), the boxes (none ticked: « Aucune connexion »), Mode (an
        `OptionSelect`, « Exactement ces connexions » by default, « Ces connexions, plus celles de
        l’utilisateur » disabled with its reason under the field), then the one sentence saying
        whom saving affects. « Retirer » only opens its `ConfirmModal`, which says what the
        members and the schedules lose.
      - In a team space, a space's own pin replacing one of the organization's says it under the
        agent (« Organisation : X · Rétablir », the default's note), and « Rétablir » takes the
        place of « Retirer ».
    - **The same connections are edited from the agent's Connexions**: for a caller holding
      `integrations:configure`, the « … » of a row whose integration is active in the space holds
      « Définir des connexions spécifiques » (none yet, and only for an agent active in the space)
      or « Modifier les connexions spécifiques » and « Retirer les connexions spécifiques », which
      open that same form, its Agent fixed to the agent, and that same confirmation.
      - Both screens go through one hook per level (`integration-detail/use-pin-editor.tsx`:
        `useSpacePinEditor`, the specific connections, the shared connections, the agents using
        the integration, the default's enforcement; `useOrgPinEditor`, one agent's organization
        pin in « Tous les espaces »), both owning their two dialogs through `usePinDialogs`, so a
        write on either refreshes both and the readiness the connections cell reads; a read it
        needs that fails is shown as an error where « Ajouter » would be, never as an empty list.
      - A member sees no menu, and the cell stays their view (padlock, « Épinglée par un admin »),
        never a link to the specific connections; a schedule's rows have no menu (they bind the
        agent);
  - the **identity of a schedule** (`ScheduleActorConnectionChoice`, in Identité, Connexions and the
    creation modal): after a 409 the refused candidates as boxes and « Aucune connexion » as a box
    of its own when optional; where nothing was refused, a line says the identity's usual resolution
    applies.

  What turns the cell amber is `gatesRun` (`use-connection-picker.ts`): the server's `run_blocking`
  while nothing is chosen (an unset override included, which inherits the cascade), the pick itself
  once a set is chosen (an under-scoped, dead or unavailable member, or « Aucune connexion » for a
  required integration). An override reaching outside a closed imposed set says so under the
  read-only cell (`override_outranked`).

  **A schedule takes no fallback**: the server refuses to arm one whose connections nobody named.
  When the caller arms a schedule that runs as themself and holds a single connection for an
  integration, the server names that connection on the write (`withScheduleFallback`); the SPA sends
  only the user's picks (`savedScheduleOverrides`) and shows the 409 `must_choose_connection` panel
  when the actor holds several; a launch that is refused is replayed with the connections the dialog
  shows in place of its own pick for the refused integrations (`retryLaunch`), a pick that is gone is
  said to be, and « Relancer » waits for the live verdict of each of them (`retryDecision`).

### Sharing a connection

- **Connection use and sharing** occupy separate table columns: Use is a read-only scope badge
  naming multi-space or single-space use by the owner; Sharing holds the access picker. The sharing
  control stays visible on narrow tables; the usage column waits for room. The member-access
  explanation is the description of the sharing dialog (« Partage de « {name} » », a `Modal` over a
  `FormBody`, like the OAuth client access dialog: never a popover, whose width cannot hold the
  modes, the rows' people and the draft's summary).
  - The dialog edits a draft of the share with `ReachEditor` (a connection never derives into
    personal spaces): the radio « Vous uniquement » (the default), « Toute l'organisation » (every
    team space, the current and the future ones) or « Espaces choisis », which alone reveals the
    list of spaces to tick. « Enregistrer » writes the whole state in one `PUT …/access`, and stays
    disabled while the draft equals what is stored. « Vous uniquement » and « Toute l'organisation »
    empty the chosen list (`accessAfterMode`); leaving the axis for « Espaces choisis » pre-ticks
    every team space the STORED axis reached, so nothing is lost until unticked, and « Espaces
    choisis » with nothing ticked yet stays open and saves as « Vous uniquement ».
  - A save that takes the connection away from a space is confirmed first (`useNarrowingGate`:
    `ReachNarrowingConfirm` names the spaces, and a sentence says that the schedules using it there
    are disabled). A refused save (`connection_pinned`) keeps the dialog and its draft open and
    shows the refusal beneath the form.
  - The trigger, a button in the Sharing cell, summarises the reach in people once the owner's
    audience is read (`GET …/connections/{connectionId}/audience`, `lib/connection-audience.ts`):
    their stacked avatars (`AudienceStack`, a `TileStack` of round `IdentityTile`s, two at most, an
    anonymous tile for each person the owner may not see by name) and « N personnes », or « Toute
    l'organisation » alone, with no faces, under that mode only (the words of a mode are never a
    summary of another), « Vous uniquement » when it reaches nobody; `reachSummaryText` (« Tous les
    espaces d'équipe », « N espaces d'équipe ») stands in while the audience is read.
  - Each space gives its headcount and names, in that space alone, the people its member list would
    show the owner: nothing ties a person of one space to a person of another, so a total over
    several spaces is exact only when everyone is named or one space is reached, and otherwise an
    upper bound, « Jusqu'à N personnes ». An open space holds every member: once one is reached the
    total is its headcount, exact, and `AudienceLine` adds that the organization's future members
    will have access too.
  - In the dialog each space, open ones included, says whom it holds besides the owner today: an
    `AudienceStack` and its names as far as the owner may see them (« Alice, Bob et 2 autres »),
    else its count (« N autres membres »); and `AudienceLine`, under the list, says whom the DRAFT
    reaches and names the first of them; the narrowing confirmation adds who loses it
    (`audienceLeaving`), naming them only when that is certain.
  - The audience is read when the dialog opens, or at once for a connection shared anywhere, never
    for one that reaches nobody. Packages and OAuth clients keep their reach in spaces: neither
    hands anyone something of the owner's.
  - Only an organization administrator owning an org-scoped connection may choose the axis: anyone
    else sees « Toute l'organisation » disabled, with who may under it. Sharing targets only team
    spaces; personal spaces are excluded from the picker and refused by the backend.

## 5. Choosing a value

| Need                                                                                 | Component                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A handful of options                                                                 | `Select`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Many options, or options worth searching (time zones, people, icons)                 | combobox: `Popover` + `Command`: `TimezoneSelect`, `ActorSelect`, the icon picker in `agent-editor/agent-appearance-fields.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Several of a small set (weekdays)                                                    | `ToggleGroup multiple` (in `FrequencyComposer`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| One value, alternative editors (an icon: Lucide, emoji, image)                       | `Tabs`, one editor per tab (`AppearancePicker`); never a `ToggleGroup`, which does not switch panels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| On / off                                                                             | `Switch` (a `SettingRow` `toggle`). Options that count only while it is on are `CheckboxField`s under it, drawn only then (`agent-editor/agent-message-switch.tsx`)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Several of a long set (scopes, permissions)                                          | `ScopeMultiSelect` (`components/scope-multi-select.tsx`, a searchable multi combobox grouped by resource, with a count and an all / none shortcut)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A model (agent, schedule, run with options, chat)                                    | `ModelSelect` (`components/model-select.tsx`, over `ModelPicker` of `packages/ui/src/components/model-picker.tsx`): the one list, in a Popover + Command, grouped by who pays (see below). Never a `Select` of models, never a flat list. The groups are `groupModelsForPicker` (`packages/ui/src/components/model-picker-groups.ts`), the chat's composer draws the same `ModelPickerList`                                                                                                                                                                                                                                    |
| The scopes of an oauth2 connection or of a permission set                            | `ScopeComposer` (`integration-detail/scope-composer.tsx`): ONE component for the connect dialog (`mode="connect"`, which adds the organization's sets as a group) and the permission set editor (`mode="scopeSet"`): tools and agents on the left, the requested permissions on the right, which stay tickable by hand. Never a second scope picker. One exception, which authors a manifest rather than a connection: the review step of « À partir d'une URL MCP » ticks the proposed auth's `required_scopes` among its `scope_catalog` (`CheckboxField`s in the shared `ScopeGroup`), before any tool or connection exists |
| Which connections of one integration                                                 | The connections cell and `ConnectionPickerModal` (`integration-connect/`), or `ConnectionCheckboxList` for a set an admin imposes: section 4. Never a menu of modes                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The space an action acts in, in « Tous les espaces »                                 | `SpaceStepDialog` (`components/space-step-dialog.tsx`) through `useSpaceAction` / `useSpaceStep`, or `SpaceField` at the head of a dialog whose content does not depend on the space (§ 9)                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Where something reaches (an offer, an OAuth client's access, a connection's sharing) | `ReachEditor` (`components/reach-editor.tsx`): the one editor of a reach, the team spaces in three modes, the subject's own (« Vous uniquement », « {home} uniquement »), « Toute l'organisation » and « Espaces choisis », whose list shows under that mode (and under the offer for a package, each space keeping its switch); its summary is `reachSummaryText` (`lib/reach-summary.ts`)                                                                                                                                                                                                                                    |
| A time                                                                               | `TimeField` (`components/time-field.tsx`): hour and minute selects, a period select only where the app's language counts in 12 hours. Never `Input type="time"`: the browser draws it in ITS locale, not the app's                                                                                                                                                                                                                                                                                                                                                                                                             |
| A schedule's rhythm                                                                  | `FrequencyComposer` (`components/frequency-composer.tsx`; the cron model is `lib/cron-frequency.ts`), never raw presets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A value to copy exactly (endpoint, redirect URI)                                     | `CopyBlock` (`components/copy-block.tsx`); programmatic copies go through `useCopyToClipboard`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A secret shown once                                                                  | `SecretRevealModal`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

A `Select` never holds hundreds of entries.

Temperature and reasoning use the same `ModelGenerationControls` (`packages/ui`): two labelled
`Field` + `Select` controls in agent settings, schedules, launches and chat. Temperature offers 0–1
in steps of 0.1 and preserves an existing value between steps; zero is not inheritance. Reasoning
offers the model's supported levels. An inherited value removes the override rather than writing a
client sentinel.

**The model picker** shows only what the PERSON can use, grouped by who pays, in this order: one
group per configuration the organization serves, named after the configuration (« Anthropic », «
Mistral »), then the caller's own connections (« Ma connexion · <label> »), then « Système » (the
instance's own models); a group the caller cannot use at all comes last.

The first row is « Hériter (<model>) » where the usage has an inheritance. The default model wears a
`Par défaut` badge; a search field appears from eight models. A model the person cannot use stays in
the list, greyed, with its reason underneath, and when the fix is theirs, one link under its group
to Paramètres › Moi ici › Mes clés de modèles. In a schedule a model served only by a personal
connection is greyed (the server refuses it: `model_credential_required`).

The groups come from what `GET /api/models` already says for the caller (`billed_to`, `config_id`,
`needs_reconnection`) plus their own connections
(`packages/ui/src/components/model-picker-groups.ts`, `lib/model-picker.ts`); a new surface that
picks a model uses this component.

## 6. Forms

- **A form in a modal**: `useAppForm` (`hooks/use-app-form.ts`, react-hook-form with « reward early,
  punish late » validation: `showError(field)`), fields through `FormField`
  (`components/form-field.tsx`) or the shadcn `Field` pieces from `packages/ui`. The form lives in a
  body component returning the `<form>`, the modal owns the chrome (tests cannot render portals).
- **A box that scrolls is `relative`** (`relative max-h-… overflow-y-auto`): the hidden input of a
  `Checkbox` and every `sr-only` text are `absolute`. Otherwise they lengthen what holds the box, a
  dialog or the whole page, and give it a second scrollbar.
- **A form built from a JSON Schema** (agent input, config, schedule inputs) is `SchemaForm` from
  `@appstrate/ui/schema-form`, imported through `LazySchemaForm` (`components/lazy-schema-form.tsx`),
  which keeps RJSF and AJV out of the entry chunk and gives the form its labels and its files; an agent's
  input form is `components/agent-input-form.tsx`. While they load, `SchemaFormOutline`
  (`packages/ui/src/schema-form/outline.tsx`) draws each field in the boxes of the form: a kind of field
  the form gains is drawn there too.
- **Its file fields** draw each file as the message box does (`ChosenFile`, `packages/ui/src/files/`): one
  on its way up holds the launch and can be taken away; a refused one says why under it, holds nothing and
  goes at the next choice.
- **The import dialog** (`components/import-modal.tsx`) refuses a file in the same words (`refusalText`).
- **A form that launches an agent** (`components/launch-form.tsx`) opens on the message box when the agent
  takes a message, over the parameters: « Lancer » sends both. Every file goes in that box, those of the
  file fields too, and the form draws the other parameters; without a message it draws them all. A required
  message or file holds the launch, and the box says so.
- **A re-run's form** is the same one, read at the version it launches: it opens on what the run was given,
  its files in the box. It sends the input whole once one value is not what a replay of the run gives, and
  nothing of it otherwise. A list of files the run was given is what the box shows, even empty.
- **What a launch form shows is what the run gets.** An emptied field takes back, once it is left, the value
  the agent gives it, as in the message box and in « Nouvelle planification »: an input can say « none » of
  a list alone. « Lancer avec options… » keeps what was set in the fields the picked version has, and
  nothing its form filled in for another; its form waits for a file on its way before it changes.
- **A schedule's forms** (« Nouvelle planification », « Entrées par défaut » in its Paramètres) hold a text
  over the parameters, as the version it runs declares it: `ScheduleMessageControl`, a field and not the
  box (Enter breaks a line), which says that no file is sent when the agent takes some. A required message
  left blank holds « Créer »; « Enregistrer » sends it, and the server refuses it. The text stays when the
  agent or the version changes, until its person clears it when that one takes none.
- Lists of text tokens use `app-ui/string-list-input.tsx`: auth/scopes commit on blur; metadata
  keywords keep their Enter/comma-only commit and normal typography.
- Local advanced disclosures use shadcn `Collapsible`; the fields keep their own draft.
- Field error text is never `err.message` (section 10).
- A group of controls (radios, checkboxes) is a `FieldSet` + `FieldLegend`, never a raw `<legend>`
  or a styled `<p>`. A legend is not a flex item of its fieldset, so `FieldLegend`'s own `mb-3` is
  the only space below it: never override it (`mb-0`, `mb-2`); `sr-only` is the one allowed
  className.

### The message box

Every message is written in one box, `ComposerBox` over `useComposer` (`packages/ui/src/composer/`), by
`LaunchForm`, `MessageForm` for an agent (§7, §13) and `AssistantComposer` for the assistant (§13). What
one alone has goes in a slot.

- **Its own width shapes it** (`@md/composer:`, in its slots too): narrow, one line; wide, the text over
  the buttons. It waits as `ComposerSkeleton`.
- **`＋`** opens the file picker, or a menu when there are several places: « Joindre au message », then the
  file fields. Under each name stands what is told of the place: the description of its field, its formats
  and size, whether the agent's settings give it a file, which one added here replaces, and for the
  assistant where a file is saved. The only place there is has no menu: the same words are the tooltip of
  `＋` and its description. A file dropped on the conversation or pasted goes with the message when it
  takes any, else to the only field, else the menu asks.
- **The files of a field stand under its name**, even when it is the only one. Those of the message have
  no heading.
- **A file goes up as it is chosen**, in the message's space. One that cannot go stays, with the reason
  under it, read out as it appears, and holds the message.
- **One line says what holds the message**, in place of the surface's `note`. While a file goes up its
  person writes on, the button is off and Enter does nothing: a press is never kept to send later.
- **Enter sends**, on a phone too; Shift+Enter breaks a line (`isSendKey`).
- **Its field takes the focus** where the surface asks (`autoFocus`), never from the side panel, and on a
  touch screen (`shouldAutofocus`, `packages/ui/src/keyboard.ts`, as for a dialog) only when its person just
  asked to write: a sent message being edited (`message-edit.tsx`), a queued one taken back.
- **A draft is the page's** (`stores/composer-drafts.ts`, which uploads through `stores/uploads.ts`), never
  a component's: it outlives its box, until sent, emptied, or the organization or the page is left; an
  edit's « Annuler » ends it too. Keys: `new`, then the conversation's id; `from:<run>`,
  `exchange:<first run>`, `launch:<agent>:<space>`; `rerun:<run>` and `edit:<turn>`, which open on the
  message sent when nothing is held; `sent:<id>`, on its way to the assistant, and `queue:<conversation>`,
  waiting to leave for it.
- **A message the assistant did not take is not lost**: it goes back to its box, above what was written
  since. At once when it was an edit or a retry cannot help, if that box holds nothing; else as another
  one leaves, or as its reader does. What is queued goes back under it as its reader leaves.

## 7. Collections

### Bodies and tables

- A **collection** is three bodies that take the same props (`CollectionState` in
  `components/collection.ts`: `isLoading`, `isError`, `empty`, `error`) and answer them in the same
  order, failure then loading then emptiness: `DataTable` (aligned columns, needs width), `CardGrid`
  (`components/card-grid.tsx`, `auto-fill`, no breakpoints) and `ItemList`
  (`components/item-list.tsx`, stacked self-contained blocks, asks nothing of its container: use it
  in a panel, a modal or a narrow tab).
  - A settings list is a table, not cards, except a list that never exceeds a handful of rows and
    whose rows hold a control that needs the width: an agent's and a schedule's Connexions are an
    `ItemList` (`package-detail/agent-integrations-block.tsx`: one block per integration, with name,
    id and access on the left, status and the admin's « … » on the right, and the connections cell
    under them at full width), so a phone keeps every part without scrolling.
  - Three tables stay raw shadcn `Table`s: the permission matrix
    (`components/permission-matrix.tsx`), an agent's schema fields, reordered by drag
    (`components/agent-editor/schema-field-list.tsx`), and a run's turns
    (`components/run-detail/run-turns-detail.tsx`).
- `DataTable` (`components/data-table.tsx`, the shadcn `Table`) under a `ListToolbar`
  (`components/list-toolbar.tsx`: search, filters behind one button, column menu; `ListFooter` for
  the count).
  - The filter row is shut on every list until its reader presses « Filtres », whatever the address
    or a default filters: the button counts what narrows the list, and « Réinitialiser » stands
    beside it once the reader filtered.
  - A column's `width` is a number of pixels: fixed, or with `elastic` the floor of a column that
    shares what is left. A header that truncates at 1440 px is a column too narrow, fix the width.
    Text a cell truncates carries its full value in `title` (a name, an email, a list); a column
    that holds a name has a floor that fits a usual one. A column whose cells say what they are (a
    run's status) sets `hideHeader`: its head is read by screen readers and named in the column
    menu, but not drawn.
  - Every column the reader keeps is drawn, at every width, and a table too wide for its container
    scrolls sideways: the width never hides a column, the column menu does.
  - Its required `tableId` is the stable key for column widths, independent of its translated
    accessible `label`; occurrences of the same table share that key. `PackageCollection` callers
    compose their columns and visibility menu directly, sharing `usePackageNameColumn` for the
    identity column (its second line is the description, else the package id in mono, so every row
    keeps one height).
- **Three rules for every table** (both live in `DataTable`, no caller opts in):
  1. **No column disappears on its own.** A column declares what it is in its definition: a READ
     column (text, badge, date) or a CONTROL column (`control: true`: a select, a switch, a tick, a
     button, a link that does something). The row's name is the read column marked `identity`, else
     the first read column; the column menu cannot hide it. When a table does not fit, it scrolls
     sideways and holds its name column (with the fixed-width columns before it) and its row's end
     (the headerless « … » column) in place (`sticky`), so a row is always named and its actions are
     always in reach. A scroll is better than a lost control, and a « … » menu is not the place for
     a dropdown: a control that is the setting (role, share, default) stays in its own column.
  2. **A row is a link.** The cover link stretches over the row; the named link lives in the name
     cell, around its whole content. A name cell with a link of its own draws the row's itself
     (`drawsLink`): `CellIdentity` takes it as `link`, and the other one as `aside`, beside it at the
     end of the name's line, never inside it.
  3. **Columns resize.** Drag the right edge of a head; a double-click gives the column back its
     declared width. The width is kept per table (its `tableId`) in `localStorage`, never goes under
     the declared one, and the table works without it (`stores/column-widths-store.ts`). Fixed-size
     ticks, the row's end, a column of icons (`resizable: false`, a run's status) and the table's
     last column (its right edge is the table's) have no handle. When the widths the reader chose
     leave no elastic column, the last one with a head takes the room left: every other column keeps
     its width.
- **List state lives in the URL** (`lib/list-params.ts`: `useListParams` on a page,
  `useLocalListParams` in a panel over or beside a page): filters are pushed, the search is
  replaced, a reset is one update. Runs and schedules are tables; files, integrations and the
  package indexes (agents, skills, MCP) let the reader choose cards or table (`ListViewTabs`,
  `stores/list-view-store.ts`, one preference per screen: a preference, not a location). Files and
  integrations default to cards, the other indexes to tables; a saved choice wins. Hidden columns
  are in `stores/column-visibility-store.ts`.
- **A filter takes several values; one whose endpoint takes one is `single`** (an agent, a period):
  a radio list in the same menu, where a pick replaces the previous value and closes the menu.
  Picked again, the value empties the dimension, or stays when the dimension has a default (« Niveau
  »): it then always holds one, and the one that narrows nothing (« Tous », `everything`) is not
  counted on « Filtres ». A dimension of two values the endpoint reads as "one, or both" (the runs'
  kind) stays a checkbox list, both ticked meaning no filter. A dimension named after what it
  filters on says so (« Produit par », not « Agent », on the files).
- Toolbar buttons have two treatments (`lib/toolbar-button.ts`): `TOOLBAR_UTILITY` adjusts the view
  (filters, columns), `TOOLBAR_ACTION` acts on the data (outline, 32 px, on a `bg-card` surface —
  the same in a detail page's header). `CollectionTabs` splits one collection into parts at the head
  of the bar; it is not a detail page's tabs.
- **Rows that unfold** (`DataTable`'s `lead`, `rowMuted`, `rowBelow`): the rows under a row are
  plain rows of the same table, on the `muted` tone. The button that unfolds them comes before the
  row's link, never inside it (`aria-expanded`, named after the row), and the link's label says the
  level; no `treegrid`. A row that unfolds nothing keeps the button's room empty when another of the
  table has one. The indentation is `LevelIndent`'s, capped (3 levels under a 32rem table, 5
  from there): the name it leads to keeps its room. While they load, placeholder rows; a failed read
  is one row with a retry.

### Runs

- **Runs** (`components/run-columns.tsx`): identity, timing and total cost only; the outcome (error,
  output, files) lives on the run's own page.
  - A list is on one « Niveau »: « Racines » (the runs page's default) unfolds each run's sub-runs
    in place, « Tous » (an agent's tab's) is flat: nothing unfolds there. When the filters
    also match sub-runs, or their count failed, a strip above the roots says so and leads to « Tous ».
  - The status leads as its icon alone at every width (`RunStatusMark`), its word on hover: the
    column is read down, and the same word on every line would only take the names' room.
  - A run takes two lines at every width (`RunIdentity`), wherever it is listed: what does not fit
    is cut, whole on hover, its duration never. On a line under 20rem the pills keep their figures
    alone and « Inline » leaves its room to the name; in a table under 32rem the tile does too. A
    name of some twenty characters is whole down to level 2.
  - **One line is one run**, in every list, a reply included: its status, its duration, its unread dot
    and, in a table, its cost with its sub-runs (`totalRunCost`). It opens that run's page, or the
    chat for a message of it (`useRunLineLink`: a list's line goes through it, a link that names one
    run keeps `useRunPageLink`). A schedule's history unfolds as « Racines » does; the dashboard's
    rows (`RunRow`) are roots and unfold nothing.
  - A run that continues another says so at the end of the name's line (`PreviousRunMark`): « Poursuit
    le run #12 », a link of its own to that run, or plain text where no page opens. Under 28rem it is
    its icon and the number, the words then being its name and its tooltip; a deleted run has an icon
    of its own. An unfolded sub-run carries it too, a message to the assistant never.
  - `SubRunsPill` says how many runs are below one, how many failed or still go. An inline run has a
    name and no number.
    Déclencheur names what launched it, the parent run first (linked), then who, and a dash when
    nothing is recorded; a sub-run unfolded under its parent leaves it blank.
  - `RunLine` is the one line that ties a run to another page.
- **A run's page** is its Journal, with the facts of the run beside it in the side panel (§13):
  « Vue d’ensemble », « Résultats » and « Trace ». One run is selected, the address's: the header, the
  panel and every page of the panel are of that one.
  - A link from there to another run's page opens on the tab the panel shows, on none while it is
    closed: `useRunPageLink` does it, for every link.
- **A run's Journal** (`run-thread/run-journal.tsx`) is the thread of its exchange over the box to
  go on with it, on the page itself, in no card and under no toolbar: the whole branch the selected run
  is on, from its first run to its last. It is drawn as the chat's exchange and never as a second one:
  the thread's column (`ThreadColumn`), one `ThreadPart` per run, spaced by its two sides alone
  (`UserTurn`, `AgentTurn`). What one shows of a thread, the other shows, but for the list of « The
  Journal and the chat », in the chat's section. **Every run is drawn alike**, the selected one and
  one alone in its exchange included, so that nothing moves from one to the other, nor when another
  comes. What only one of them would show goes to its Trace.
  - Which run a part is stands at the right end of the row under its reply, as soon as the exchange is
    read: its duration once it ended, the status as its icon (`RunStatusMark`), then « Run #42 ». The
    number is at the edge in every state, so it stays in place as the run ends, and the numbers line
    up from one run to the next. The name of another
    run is the link that selects it; the selected one's is in `text-primary` and leads nowhere. On a
    phone the model is cut first, never the number, and in a row under 320 px « Trace » is its icon
    alone, here as in the chat. The part's own accessible name is « Run #42 ».
  - A part opens on the person's side, `UserTurn`: files, then `UserBubble`, then its row
    (`UserTurnFooter`), with « Copier » when they wrote something. It holds what was said and nothing
    else (`runOpening`): the answer to the question the run above asked (`GivenAnswer`), each
    question muted over what was answered, and who gave it; the run's message, text and files; or an
    inline run's prompt. Parameters are not there, whatever they are called: its Trace has them, and a
    run launched with them alone opens on the agent's side. Beside something said, the files of the
    file fields follow the message's, each group after its field's name. The run of a chat
    message has no input: what was said is read off its transcript and drawn as the chat draws it
    (`SentMessage`), with nothing on that side when the platform opened the message. A prompt past its
    retention is said in words in its place; so is a message the reader's role does not show.
  - What an application says came before its message (`reported_history`) is one folded line over the
    person's side (`ReportedHistory`), never a turn of the thread, since nobody here recorded it, and
    « Copier » leaves it out.
  - Then the work, folded, and the answer (`RunWork`), on the column's edge without an icon as in the
    chat, the files, and a failure as an `Alert` where the answer would be, said once. The files come
    once the transcript is read, or could not be, for it not to push them down.
  - A structured output is one line, « Sortie enregistrée », and nothing of what it holds: it opens the
    Results, where its fields are read on one column at every width (`StructuredOutput`), a dash for
    one returned empty. « Voir le JSON », under them, leads to the call that recorded it: its page,
    over the Trace.
  - An action or a file opens as a page of the side panel; one of another run selects that run, as
    the line of its output does. An action's page is that of its line in the Trace, which « Voir dans
    la Trace » leads to.
  - A run it launched leads with its agent's tile and keeps the files it published under its line, folded
    or not (`sub-run.tsx`): all of them once it is over, each as it comes while it is unfolded. A call
    keeps its card in view (`call-cards.tsx`): the package it created, the skill it read, the memory it
    wrote, one line each and nothing to act on.
  - The row under the reply (`TurnFooter`) is always there, at one height, with the model, « Copier »
    and « Trace » (`TurnSignature`) once the run ended, as in the chat: a run alone in its exchange and
    one that said nothing have « Trace » too. That of another run selects it. The loader and its clock follow the chat's rule (§ « The
    thread »); until the run's loop opens, that row says « Démarrage… », but for the run of a chat message,
    which starts nothing.
  - What the platform wrote to the agent and the routine steps of the system are in neither the Journal
    nor the chat (`transcriptBlocks`); a warning and an error are in both.
  - **A question** (`run-question.tsx`) is one card where the agent asked it, at the end of its
    turn: the form (`QuestionForm` of `packages/ui`), whoever reads it and whatever became of the
    question. `pendingQuestion` says which case the reader is in: the form in use, or out of use
    with a sentence and at most one way on. « Abandonner » is confirmed. Settled, the form keeps its
    size, its title and its buttons, `disabled` and filled with the answer (`question.answer`, empty
    when it was skipped or given in a message), so that nothing under it moves; the next run opens
    on that answer all the same. The card says that one was given only when the run that gave it is
    not the reader's to know. What it says is what the server holds: a reply or an « Abandonner »
    that fails reads the run again. « Aller au plus récent » leads back to the card from higher in
    the thread; the questions of the reader's assistant are answered in the chat, by « Répondre » in
    the header.
  - A gap is said on a rule across the column (`ThreadRule`), above the run that follows it.
  - The switch « 1 / 2 » (`VersionSwitch` of `packages/ui`, the chat's own) stands under the
    person's side, in its row and always in view, for a message or an answer, and opens the version
    chosen itself. It replaces the address, so Back leaves the page; the switch stays where it was on screen, with the focus.
  - The thread opens on the card of the question its run waits on (its title at the top when it is
    taller than the view), else at its end, as in the chat. When other runs follow its run, it opens on
    that run, whose top stands under the top of the screen, with nothing of the row above it, or as high
    as the end of the thread allows (the thread at its very top for its first run); and where it is when
    that top is already on screen. `ThreadSkeleton` stands there while the runs of its exchange are read,
    those it continues and, once it is over, those that may follow it: nothing is drawn before where it
    opens is known, and it opens once. It holds the place of the person's words, but for an agent that
    a list already read says takes no message (`takesWords`). A first run in progress waits for
    nothing. The reader's own scroll takes over (`createThreadScroll`, the one controller of its
    scroll). Until a part comes near the screen its two sides are
    skeletons, and its row already says which run it is; the runs read above, of any height, move
    nothing in view. The focus
    of a link that goes away once followed lands on the run opened, on its question first.
  - While sub-runs of the exchange's last run go, a band at the foot (`running-sub-runs.tsx` over
    `RunningBand`) says how many, the title's own number for that run, on the message box or alone where
    there is none. The thread always keeps the room for it at its end (`ThreadColumn`) and the band lies
    over it: it comes and goes without moving a line.
  - `MessageBox` stands under the scrolling thread where the reader can go on with an exchange of
    theirs, whichever of its runs the page is of, and leads to the new run. A question that waits takes
    it as its answer, without parameters nor file fields; where the agent takes no message, a sentence
    in the box's place leads to the card. When the run takes none any more, a box that holds one stays
    and says so.
    - It takes what the agent declares at that run's version (`MessageTakes`). « Paramètres » holds the
      fields, and a required one without a value stands in the box, a file apart: the agent still has the
      files of the earlier messages.
    - A refusal is said in the box and keeps all of it; once that box is gone, it is a toast. Once the
      thread ends on a run that neither the reader chose nor this page launched, the note says so, the
      button names that run and Enter sends nothing.
    - While the agent's fields cannot be read, nothing leaves: a `RetryAlert` under the box says so.
    - Under it, in a shared space, « Visible par les membres autorisés de l'espace X »
      (`SpaceReadersNote`), whose icon stands in the header too from 896 px (`SpaceReadersIcon`): those
      whose role reads everyone's runs there may read what is written. Nothing in a personal space.
  - A table or a code block wider than the column scrolls in its own box.
- **A run's Trace** (`run-detail/run-trace.tsx`), the last tab of the panel, is all that one run
  recorded, for who looks into it: the same lines, one per entry and never grouped, what the
  platform wrote to the agent and the system's steps included. What it was launched with comes
  before them: the run it continues (`PreviousRunLine`), a link to that run's Trace, then its input;
  a search or a filter leaves it out, and finds it in the message received. The toolbar: search,
  « Type », copy, export.
  - **Every line opens what it holds, pressed anywhere on it** (`TranscriptLine`): a call, a
    reasoning, a text, a step, the input. A wide panel reads it at the right of the list, whose line
    is marked; narrower, it is a page over the list (§13 « A list and its detail »). No icon stands at
    its end for it. The line holds one button of its own for the keyboard, its text can be selected,
    and a link in it keeps its click. What is still being written opens nothing yet.
  - Nothing unfolds in the list. What the agent wrote, an error and an external tool's frame are read
    whole there; what the model was given (the system instructions, the message received) and its
    reasoning are one line each. A run it launched is the one exception: its chevron, and it alone,
    unfolds the run's work under its line.
  - The page of a line (`LinePage`) holds a call's values, else its text: what the model was given
    verbatim, in the box of a tool's values (`JsonView`), what it wrote in `TRACE_PROSE_CLASS`, its
    titles at the text's size; a step is its entry as it is stored, which « Copier l'entrée » copies
    from every page. The input is drawn as the overview does (`RunInput`): the message, then,
    under « Paramètres », what the agent's fields were given.
  - It has arrows and its place among the lines, « 9 / 31 » (`LineSteps`): all those of the run, or
    those a search or a filter kept. An arrow with nowhere to go is `aria-disabled`, so that it keeps
    the focus. The line read is marked in the list, and brought into view when it is not. A wide panel
    where none was opened reads the first line of where the Trace opens.
  - An action pressed in the Journal, or in the thread of a chat, leads there: to the Trace of its run,
    on that line, no filter hiding it.
  - The chat's is the same component (`TraceView`, `run-detail/trace-view.tsx`), a heading over each
    reply (§13 « Context panel »).
  - A search reads what the pages hold too, and says « dans le contenu » on a line found by it.
  - A count of the overview opens it on its filter. The address of a line (`lineLink`: its id,
    `?entry=42:3`; an entry's alone names its first line) opens its page over the Trace. From where
    that line is read already (« Voir dans le run »), the link leads to it alone, marked (`IN_PLACE`).

### Model configurations

- **Model configurations** (Paramètres › Paramètres de l'organisation › Modèles; Paramètres › Moi
  ici › Mes clés de modèles; code in `components/model-configs/`). The rule that reads the whole
  page: **a configuration is a service the organization set up; its connections serve its models.**
  A row is a configuration, never a key nor a model.
  - **Vocabulary, everywhere (`apps/web`, `packages/ui`, `packages/module-chat`, fr and en):** a
    **Configuration** is the service as the organization set it up (its label, a gateway's endpoint,
    its models, and who provides its connection, the organization or each member:
    `lib/model-configs.ts`). A **Connexion** is what serves it: an API key or a subscription, owned
    by the organization (« Connexion de l'organisation ») or by a member (« Ma connexion »). A
    **Fournisseur** (Provider) stays the company that runs the model. Plus **Système** (the
    instance's own models).
  - **One row per configuration**, collapsed to its state (`ConfigStateBadge`) and the repair it
    needs, open to its connections and models. The organization's default model sits above the list,
    not in a row. A narrow row (`row-layout.ts`, shared with « Mes clés de modèles » and the
    skeleton) moves badge, repair and menus under the label.
  - **A connection whose quota is exhausted** says until when in a `secondary` `QuotaBadge`, in place
    of « Active »: information, nothing to repair. Suspended, « À reconnecter » and « Inutilisée »
    come first.
  - **« Ajouter une configuration » is one dialog, in three steps** (`AddConfigFlow`, driven by
    `nextAddConfigStep`): the service, its connection, its models. The title names the step and
    takes the focus. A configuration that takes several ways to connect asks « Comment vous
    connecter ? » first: one tile per way, nothing preselected, who pays said on the tile. With one
    way its form opens at once and says who pays itself; « Retour » returns to the choice. «
    Connecter plus tard » goes on to the models without a connection. Closing (✕, Escape, « Fermer
    ») ends the flow at any step after the service and the configuration stays; a pairing in flight
    asks before it closes.
  - **Who pays before the secret.** Every connect deed says whose connection it is before asking for
    the key (`modelConfigs.payer.*`), and offers only the configuration's side. « Qui fournit la
    connexion » is two choice cards, each saying what it entails; the server's refusal stays inline
    under them (`provided-by-options.tsx`).
  - **« Mes clés de modèles »** (Moi ici, `pages/me/models.tsx`) shows each configuration in one of
    three states (`personalServing`): provided by the organization, the member's own connection, or
    « À connecter ». A personal connection left on an organization-provided configuration is «
    Inutilisée », deletable from the row.
  - **The model list speaks of ACCESS, never of deleting a model** (`model-choice-dialog.tsx`).
    Ticked is access, unticked is none: « Enregistrer » sends one `POST /api/models/apply`, which
    switches models on or OFF and never `DELETE`s (the footer says « Accès retiré pour N modèles »).
    The default model's box is locked; the default is set in « Modèle par défaut ». A service that
    does not publish every id it serves ends its list with « Ajouter un identifiant de modèle »: the
    id typed joins the list, ticked, and ships with the rest: there is no second save.
  - **Deleting a connection** is a plain `ConfirmModal`: the configuration and its models stay, and
    a model nobody serves any more reads « À connecter ».

### Permission sets and connection requests

- **Permission sets and connection requests** (an integration's Authentification and Connexions,
  code in `components/integration-detail/`). A **permission set** (`scope set` in code) is an
  organization's named list of one auth's scopes, a suggestion the connect dialog offers; only an
  oauth2 auth with scopes to choose has any.
  - `ScopeSetsSection` is a `DataTable` (name over description, permissions named by `scopeLabels`,
    a `text-warning` line in words when the integration lost some, « … » with Modifier and
    Supprimer) whose row click and header button (`TOOLBAR_ACTION`) open one `FormModal`,
    `ScopeSetEditorModal` (fields in `ScopeSetFields`, the draft in the modal, the composer above in
    `scopeSet` mode); its empty state repeats the header's button.
  - A **connection request** is a space admin asking members to connect an integration with a set.
    `ConnectionRequestsSection` (readers of `connection-requests:read`, the working space only) is a
    `DataTable` of the last 200 requests (a muted line says when there are more), each recipient
    with `RecipientStatus` (En attente, Connecté, Refusé, Ne peut plus connecter), « Retirer la
    demande » in the row's « … » behind a `ConfirmModal`; its header button « Demander une connexion
    » is disabled, with the failure shown inline, when the sets cannot be read, and opens
    `ConnectionRequestModal` (a `FormModal`, fields in `ConnectionRequestFields`): the auth when
    several offer sets, the set, the recipients as boxes (the members `GET
/api/connection-requests/recipients` returns, never re-derived from roles; a refused recipient
    is said under them, any other refusal is shown under the fields), an optional message.
  - **A recipient sees their request without the bell**: `ConnectionRequestInvites` draws each
    request of the integration as `ConnectionRequestNotice` above the connections list, with «
    Connecter » opening the connect dialog on it (`connectScopes=<auth>&connectionRequest=<id>`,
    `lib/connect-request-params.ts`, the same address its notification leads to), which says a
    request that no longer waits and stays usable.

### Notifications and packages

- **Notifications**: the bell (`components/notification-bell.tsx`) and the history
  (`pages/me/notifications.tsx`, a heading per local day: `lib/day-groups.ts`) draw the same row,
  `components/notification-item.tsx`; what each kind says and where it leads is `notificationRow`
  (`lib/notification-row.ts`). Both filter with `NotificationReadSwitch` (« Toutes · Non lues »,
  `components/notification-read-switch.tsx`).
  - A row is the tile of the package it is about (`NotificationTile`, a neutral one for none) with
    the kind's glyph on its corner in the kind's tone, a short title, two lines of detail, then the
    space and the name of what the row opens. The date ends the title's line on a wide row and
    follows the space on a narrow one. An unread row has a dot and the foreground colour, a read one
    `text-muted-foreground`; a screen reader hears the kind and « non lue ». A question stays unread
    until it is settled: the server keeps it so, and its menu offers no « Marquer comme lu ». The whole row is one link; the history's « … » menu
    stands beside it, never inside.
- **Packages** (agents, skills, integrations, the organisation catalogue) are one list:
  `components/package-collection.tsx`, with `PackageCard` and `packages-table.tsx`. Do not build
  another.
- **An integration's source** (API · MCP distant · MCP local) is worded in one place,
  `IntegrationSourceLabel` (`components/integration-source-label.tsx`): the table column, the card
  line, the package sheet and the Studio page all draw it, and a local one says « indisponible ici »
  (a focusable hint with its explanation) when this instance cannot run local servers.

### Row actions

- **A row has ONE way to act** (`TableRowActions`, `components/table-row-actions.tsx`): the « … »
  menu holds EVERY action of the row, and nothing else sits at the row's end. No pencil, download,
  reconnect or gear icon beside it, in any table. One exception, on a card row and not a table's: «
  Mes connexions » draws what repairs a connection under its name, since a notification leads there
  for that alone.
  - Order, always: edit or rename first, the resource's own deeds next, delete last behind a
    separator.
  - A click on the row opens what its main deed did: its detail through `rowHref` (a row link is
    never replaced), else its detail panel or its edit modal through `rowAction` (`rowActionable`
    leaves the rows it does not apply to static: an invitation no longer pending, a space you are
    not a member of).
  - **Rename** is a menu entry (`btn.rename`) and the only way in: it opens the shared rename modal
    (`RenameModal`, one field on the current name, Cancel and Save; focus returns to the row's « …
    »). The name is the row's plain text (`RowName`, raised above the row's cover so its `title`
    reads, and `DataTable` hands its click to the row, which opens as everywhere else): no
    click-to-edit, no pencil on hover, and every renamable name has its « Rename » entry in the same
    row's menu.
  - A row with nothing to offer has no menu (no `menuLabel`), and a row whose only deed is the click
    (an integration that opens its page) has none either: no empty menu for one deed. A control that
    IS the setting (role select, switch, tick, share editor, default) stays in its own column; it is
    not an action of the row.
  - The `ROW_ACTION_BANS` lint rules (`oxlint.config.ts`) fails on a direct action beside the menu.
    A row is a link through the first cell (`rowHref`), a titled element inside it needs `relative
z-10`. Whatever is raised and is not a control (a name, a held cell) hands its click to the row
    (`handOver` in `data-table.tsx`: a plain click, on anything that is not a link, button, field or
    tab stop), so a click on a name opens the row like a click anywhere else. A menu deed that opens
    the page's own modal pre-filled on the row says so in the modal's initial value (the roles
    page's « Prévisualiser » opens the preview on that role), the same modal as the page's Actions
    menu.

### States and adding

- States: a skeleton (section 1), `EmptyState`, `ErrorState error=…`, and for an unreadable resource
  `ResourceErrorState` (`components/page-states.tsx`). Never a silent redirect.
- **An empty collection you can add to always offers the add button** (`EmptyStateAction`,
  `components/page-states.tsx`, a white outline button with a `+`, as `children` of the
  `EmptyState`), and only to someone who may add: the same condition, label and handler
  (`setOpen(true)`, `creation.open`) as the entry in the page's Actions menu (`SettingsPageActions`,
  `PageActionsMenu`), written once and reused, never a second implementation.
  - The page's own entry stays: the empty button repeats it, it does not replace it. **The empty
    state is the one place a visible button is repeated on purpose**: where the add is the page's
    primary deed (every settings page, the schedules list) or sits in the header (an integration's «
    Ajouter une connexion »), the empty state offers it too, because the empty collection is where
    the eye lands and the next step belongs there. The copy is the same action (one `MenuAction`, or
    for an integration one `useIntegrationAddConnection` flow for both), never a second
    implementation; a `disabled` one stays greyed with its `reason`, and its test id is the page
    entry's through `emptyStateTestId`, so a lookup by id keeps one match.
  - A person who may not add gets the sentence alone (it says who can, or says nothing about
    creating); the hint never promises a button that is not on screen. A filtered empty (« Aucun
    résultat ») offers « Tout effacer », never the add button. Not concerned: collections nobody
    creates by hand (runs, the journal, memory, devices and CLI sessions, shares, tools of a
    catalogue, files) and an empty state that is a fault or a locked page.
- Adding something is one gesture: the surface (white) outline button with a `+` icon (the page's
  primary deed, or an empty state's), or an item in the Actions menu, opening a modal; when « create
  » means a whole editor (agent, skill) it is a link to that page.

## 8. Cards, badges, atoms

### Badges and notices

- **Status badge**: `RunStatusBadge` from `components/status-badge.tsx` maps a run status (success,
  input_required, failed, running, pending, timeout, cancelled) to the `packages/ui` `Badge` variant,
  icon and translated label; `input_required` asks for something, so it takes the warning tone, with a
  border that tells it from a timeout. What a run shows is `shownRunStatus`: `answered`, neutral, once
  its question was. `compact` is a bare icon in a narrow container. A list of runs (the runs table,
  `RunRow`) draws `RunStatusMark`, the icon alone, where `unread` adds the dot.
  Other statuses have their own small component, same `packages/ui` `Badge`: `ScheduleStatusBadge`,
  `ModelUnavailableBadge`, `HealthIssueBadge`; an integration's tool wears one badge from
  `toolStatusBadge` (`lib/tool-status.ts`), what the label leaves out (the space, the date) drawn
  under it. The status tones (`success`, `warning`, `running`, `pending`, `failed`…) are variants of
  the `packages/ui` `Badge`, and `info` / `warning` / `success` of `Alert`: no wrapper.
- **Notice**: every inline notice is the `packages/ui` `Alert` — never a hand-built tinted `div`.
  One anatomy: the tone's icon (drawn by `Alert`; `icon` swaps it, `icon={false}` drops it), the
  text (`AlertTitle` over `AlertDescription`, or a description alone, which then reads in the
  foreground colour), and at most one control in `action`, centred at the end of the row. Tones:
  `default` (neutral: a role limit, a fact), `info`, `warning`, `destructive`, `success`; the tone
  tints the surface, border and icon, never the text. `size="sm"` inside a form or a dialog. A
  static fact passes `role="note"` (`RoleLimitNotice`).
  - `MetaBadge` (same file) is the outline badge that says WHAT a row is (Inline, Supprimé), not how
    it ended. `ConversationBadge` wears it on an agent, after its name; in a narrow table, its icon
    alone. A version is a `secondary` badge with `font-mono`; an agent whose working copy differs
    from its last published version (or has none) wears « Brouillon » in its place, and only then; a
    disabled reason hangs on `DisabledReasonTooltip`.

### Identity and naming

- **Identity**: one tile draws every identity — an agent, an organization, a space, a member, an
  end-user: `IdentityTile` (`packages/ui/src/components/identity-tile.tsx`), sized by one `size-*`,
  an image covering it, a glyph or the initials on its colour; `shape="round"` for a person.
  `PackageIcon` (`components/package-icon.tsx`), `EndUserAvatar` and the user menu's avatar are
  callers of it, `ActorLabel` names the member or end-user a schedule or an integration's call runs
  as. An organization is drawn through `orgTile`, a space through `spaceTile` (both
  `lib/identity-tile-props.ts`): a team space by its own icon and colour, the viewer's own personal
  space as the viewer, an orphaned one as a departed person.
  - Its colours are the `APPEARANCE_COLORS` palette (`--identity-<key>` for the tint and
    `--identity-<key>-foreground` for the glyph, 4.5:1 in both themes, in `styles.css`; tile classes
    in `packages/ui/src/identity-colors.ts`), never a raw Tailwind colour; no colour chosen means
    one hashed from the id (an end-user's and a person's always is). `AppearancePicker`
    (`components/appearance-picker.tsx`) is every identity editor — an agent's, an organization's, a
    team space's: the icon forms the entity allows, a palette colour or « Automatique ».
- **Naming spaces and integrations**: A space is named with `SpaceName`/`SpaceNameOf`, several with
  `SpaceTileStack`; the integrations an agent connects to, on its card, its row or a run's line in
  the chat, with `IntegrationLogoStack` (`@appstrate/ui/components/integration-logo-stack`).
  - Both are `TileStack` (`@appstrate/ui/components/tile-stack`), the one overlapping stack: a new
    kind of stacked tile renders through it, never a stack of its own (the chat's glyphs included).
  - Several things named on one line (a package's spaces, an agent's integrations, a member's or an
    invitation's spaces, the people a connection reaches) read the same way, through
    `NamedTileStack` (`@appstrate/ui/components/named-tile-stack`): the tiles, the first one's name,
    the others counted « +N » with their names in a tooltip.
  - A line with no room for a name draws the tiles alone, three at most then « +N », every name in
    the tooltip (`LabelledTileStack`, `tilesOnly` on `SpaceTilesOf` and `IntegrationLogoStack`).
    Inside a link, a button or a menu row the names ride in `title` instead (`interactive={false}`):
    no focusable trigger nests there.

### Cards

- **Cards**: a summary block on a detail page is `DetailSectionCard`; a titled pane is `SectionCard`
  (`components/section-card.tsx`, a real `<h3>`); a figure with a label is `OperationalStat` (a `dl`
  row); a label and value fact grid is not a collection. Entity cards in lists: `PackageCard` (every package type, the dashboard's agents
  included), one height whatever it carries: a one-line name, two lines of description held however
  short, and a footer of stacked tiles alone and its action — no version, no keywords, a run in
  progress and unread runs marked on its tile; a run as a dense list row is `RunRow` (the
  dashboard); the chat's context panel draws its agents on two lines (section 13).

### Usage and calls

- **Chart**: `DailyCallsChart` (`components/integration-detail/daily-calls-chart.tsx`) is the one
  chart: stacked bars in CSS, no library, one axis whose top is a round number (`scaleTop`,
  `lib/daily-calls.ts`), `bg-primary` under `bg-destructive` (failures, 3 px at least) and a legend
  naming both. No tooltip: one line above the plot reads the period's total, or the day hovered,
  focused or chosen. The days are one tab stop moved by the arrows, and each one's accessible name
  is its sentence: the text alternative. Each day links to what it counts; a finger's first tap
  reads it, the second opens it.
  - `compact` (72 px) stands over that list, on the same filters: the chosen day is outlined on
    `bg-muted`, nothing fades, and choosing it again clears it.
- **Period**: figures over time open with a `ToggleGroup` of lengths (« 7 jours · 30 jours · 90
  jours »), kept in the address (`?period=`), the dates it covers beside it: whole days of the
  reader's (`lib/usage-period.ts`), read up to now without an end date, so the query key holds all
  day. What is not known is « — », never 0, and a period older than the records says since when they
  exist.
- **From a figure to its rows**: the integration's « Utilisation » is two views of one tab
  (`CollectionTabs`, « Synthèse · Appels »). The number of calls, the failure rate, a day, a caller
  and a named tool link to the rows they count, already filtered; a zero figure and an HTTP request,
  which no filter names, do not. A day of the chart always links, without a call too. The whole
  state is the address (`lib/usage-view.ts`), and a value the page cannot show reads as absent.
- **Who made a call**: `CallerIdentity` (`components/caller-identity.tsx`) draws what `useCaller`
  (`hooks/use-caller.tsx`) says of it, in a table, a call's detail and the filter's choices: an
  agent's own tile, a neutral one for an inline run (faded for a deleted agent), the glyph of a
  conversation or of an API or MCP client. What launched a run is `RunTrigger`, another question.
- **An action and its calls**: an action is what an agent asked (a `tool_call` of the run's
  transcript), a call what left for the service (a row of « Appels »); one action makes any number
  of calls. Both open the same detail, `CallDetail` (`components/call-detail.tsx`), « Appels » in a
  panel over the page (`DetailSheet`, `components/detail-sheet.tsx`), a run's page and the chat in a
  page of their side panel: the call's facts, then the action's arguments and response; the calls of
  an action that made several are under it, a line each. In « Appels » a click on a row always opens
  it (`?call=`), whatever made the call, and « Voir dans le run » leads to the run's Trace, open on
  the action (`?entry=`). In the Journal, the chat and the Trace, the action's line opens it.
  A call is of the only action that bears its id, whatever that one's name. A provider may give
  several one id: the integration and the tool of the call tell them apart (`actionsOfCall`). When
  they do not, one sentence says so: the call shows no action and leads to the run, and the action
  shows none of those calls.
- Cards are `bg-card` with a `border` on the canvas; a clickable card is one stretched link
  (`absolute inset-0`), never a link around a button.

### Shared atoms

Check this table before writing one of these again. Paths without a prefix are in `components/`.

| Need                                                       | Component                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A button whose action is in flight                         | `PendingButton` (`app-ui/pending-button.tsx`): spinner before the label, `aria-disabled` so the focus stays |
| A labelled control with its hint and error wired by id     | `FormItem` (`app-ui/form-item.tsx`), what `FormField` is built on                                           |
| Rows the user adds and removes                             | `RowsEditor` (`rows-editor.tsx`)                                                                            |
| One radio choice drawn as a tile                           | `ChoiceTile` (`app-ui/choice-tile.tsx`)                                                                     |
| Cells of a `DataTable` (text, identity, date, dash)        | `CellText`, `CellIdentity`, `CellDate`, `CellEmpty` (`table-cells.tsx`)                                     |
| A skeleton line or badge at the exact size of the real one | `SkeletonLine`, `SkeletonBadge` (`skeleton-line.tsx`)                                                       |
| A count bubble (nothing at zero, « 99+ » at most)          | `CountBadge` (`count-badge.tsx`)                                                                            |
| A past moment, exact date on hover                         | `RelativeTime` (`relative-time.tsx`)                                                                        |
| When a schedule fires                                      | `ScheduledAt` (`scheduled-at.tsx`)                                                                          |
| A run's duration, live or ended                            | `RunDuration` (`run-duration.tsx`)                                                                          |
| A run's cost, with its pricing caveat                      | `RunCostReadout` (`run-cost-readout.tsx`)                                                                   |
| What a run cost with every run below it                    | `RunTotalCost`, and `SpendReadout` for any spend (`run-total-cost.tsx`)                                     |
| A copy button                                              | `CopyButton` (`@appstrate/ui/components/copy-button`)                                                       |
| A label above its value, in a fact sheet                   | `Fact`, `FactGrid` (`@appstrate/ui/components/fact-grid`)                                                   |
| A failed read inside a page, with a retry                  | `RetryAlert` (`retry-alert.tsx`); `RunsReadError` in a runs table                                           |
| A detail resource the space cannot read                    | `UnreadableDetail` (`unreadable-detail.tsx`)                                                                |
| A usage gauge                                              | `UsageBar`, `UsageMeter` (`usage-bar.tsx`)                                                                  |
| An integration's logo, a file's type icon                  | `IntegrationIcon`, `MimeIcon` (`@appstrate/ui/components/integration-icon`, `mime-icon`)                    |

## 9. Dialogs and creation

### Modals

- Always `<Modal>` (`components/modal.tsx`, open while mounted: render it conditionally; give it a
  `description` when the title is not enough), never `Dialog` directly; a confirmation is
  `ConfirmModal`, an `AlertDialog` (an outside click does not dismiss it). A page is never a dialog
  (§2, the four shells). A popover that needs the whole width on a phone becomes a bottom `Sheet`
  there (`notification-bell.tsx`).

### Acting in a space

- **An action that needs a space it does not name** in « Tous les espaces » asks in the space step
  (`SpaceStepDialog`, `components/space-step-dialog.tsx`), at click time, never in a button or a
  menu. `useSpaceAction().run(act)` counts the spaces that fit: none, the action is hidden or greyed
  with its reason; one, `act(spaceId)` runs at once and the next step or the toast names the space
  (a destructive act shows its confirmation naming it, with no selector); two or more, the step
  opens, then `act(spaceId)` opens the usual step. The step is one single choice (radio list).
  - Its title carries the verb and the object (« Lancer “Veille IA” dans quel espace ? »), its
    button is the verb, never « Continuer ». Spaces are ordered personal first, then alphabetical,
    each with its `SpaceTile`.
  - Preselection: the personal space for create, run from a list, import, duplicate, install and
    use-in-agent; the owner on the object's own page (personal when the owner does not fit).
  - Nothing is remembered between openings. Spaces that do not fit are not listed, one line sums
    them up (« 2 autres espaces : l'agent n'y est pas actif »).
  - The step is a state modal of the component that offers it (`useSpaceStep`: render its node
    beside the trigger), never a global host; a `prepare` read runs after the pick, the confirm
    button pending meanwhile.
  - The « field » variant: a dialog whose content does not depend on the space (a destructive
    confirmation, duplicate, import) carries `SpaceField` at its head instead of a separate step;
    Run and Schedule always use the separate step, their form depends on the space. A URL modal
    opened for a chosen space carries it as a companion (`?in=` for `?create`). Placing a package is
    the exception (the sheet's « Accès » tab, see § 3).

### State or URL

- **Two kinds of modal, nothing in between.**
  - **State** (the default): a `useState` in the component that offers it, mounted while open
    (`{open && <FooModal onClose={() => setOpen(false)} />}`). Creations, confirmations, one-off
    gestures, a secret shown once, pairings, the chat: none has an address, none survives a reload,
    Back does not close it. A creation modal that several pages offer is mounted by each of them.
  - **URL** (`useUrlModal` / `useUrlModalTarget`, `hooks/use-url-modal.ts`): only what is worth a
    link: the detail or the edition of an object a list or a table row opens (`?endUser=<id>`,
    `?editOauthClient=<id>`), a share, a view, or a creation another page sends the user to
    (`?newSpace=1` from the organization switcher, the `?create` hand-off). Such a modal can be
    linked, reloads onto the same modal and Back closes it: opening pushes an entry, closing goes
    back over it (or replaces it when the address opened it). An edition reached from another
    modal's button (an end user's, from its detail) is a state of the page instead.
  - **Naming** of a URL param: the act and the object, camelCase (`?editOauthClient=<id>`,
    `?endUser=<id>`); `1` when there is no object, the object's id otherwise. Export the name when
    several entry points open the same modal (`NEW_SPACE_PARAM`). A param that qualifies the modal's
    object rides with it as a **companion**: `?connectionRequest=<id>` beside
    `?connectScopes=<auth>` names the request the connect dialog opens on and leaves the address
    with the dialog (`CONNECT_SCOPES_COMPANIONS`, `lib/connect-request-params.ts`).
  - **An object that may not exist**: `useUrlModalTarget(name, items)` resolves the id against the
    loaded list and drops the param for an id it does not hold: with the « Élément introuvable ou
    inaccessible » toast when the id never resolved (a link to a deleted, mistyped or out-of-reach
    object), silently when its object left the list (deleted from its modal, renamed). Pass
    `undefined` while the list loads, never `[]`. Never `find` by `param.value` by hand.
  - **Handing over** from a URL modal to another modal: close the first, open the second
    (`detailParam.close(); setEditUserId(id)`). Closing a URL modal goes back one entry, which lands
    a frame later: the two overlap for that frame.
  - **Leaving** for another page: `navigate(to)` from a state modal, `navigate(to, { replace: true
})` from a URL modal. A state modal belongs to its component: when the destination keeps that
    component mounted (a detail page reused for another id), key the page on the id
    (`AgentDetailBody`, `SkillDetailBody`, `RunDetailBody`) or close the modal first.

### Particular dialogs

- **Choosing the OAuth client at connect** is an administrator's: for whoever may configure the
  target, with at least two usable clients, the field (`OAuthClientChoiceField`) stands above the
  scopes in the connect-scopes dialog, else in a `FormModal` of its own (`OAuthClientChoiceModal`)
  opened before the popup, the default preselected. A member connects through the space list's
  `default` with no step, and where none resolves « Ajouter une connexion » is disabled with the
  reason; « Ajouter » (pending) waits while the client list loads, and a row's « Reconnecter »
  (disabled) while an administrator's does.
- **A queue to decide** (the tools waiting for a review) is never a stack of cards under the table.
  - One item opens a state `Modal` from its row (`ToolReviewDialog`); the decision closes it. A
    blocked item nobody approved opens it from its switch: approving also lifts the block.
  - The warning notice that counts the queue and the list's « Actions » menu also open a batch
    dialog (`ToolBatchReviewDialog`), from one item, under the same label, which says the decision
    and its count (« Approuver les 3 outils… »): one checkbox list, everything ticked, its groups
    folded past ten items, each item's detail expanding in place (never a nested dialog), and the
    decisions in the footer with their count. It says what becomes of the unticked items, and stays
    open to name the ones the server refused, the focus on them.
  - The list is frozen while it is open (`useToolBatchReview`): a refetch never slips an unseen item
    into the decision, and after a decision what still waits comes back unticked (a failed write
    keeps the ticks).
- **Closing a form modal abandons its input**, whichever way (Annuler, a click outside, Escape,
  Back): the form is mounted only while the modal is open (`{open && <Form />}`), so it reopens
  empty on a creation and on the stored values on an edition. Never keep a draft in a component that
  stays mounted while the modal is closed. A message is the exception (§6).
- Destructive acts: `ConfirmModal` (`components/confirm-modal.tsx`). Its title names the act («
  Supprimer la planification ? »), its body says what changes, its button repeats the verb through
  `confirmLabel` (« Supprimer »), never « Confirmer ». It closes itself on a refusal;
  `keepOpenOnRefusal` when it shows the refusal inline. A delete hook never refetches the page being
  left (a 404 GET): it invalidates the list, and the item's detail with `refetchType: "none"`.

### Creating

- **Creating a small object** (schedule, model, webhook, key): a modal asking only what it needs to
  exist, opened from every entry point with the context preselected, then the object's page takes
  the rest (`components/new-schedule-modal.tsx` is the example to follow).
- **Creating a package** (agent, skill, integration): the creation hand-off modal
  (`components/creation-handoff-modal.tsx`, `hooks/use-creation-handoff.ts`: url (when offered) /
  manual / chat / import), then, for the manual way, `components/create-package-modal.tsx` (name,
  identifier, description, plus an agent's prompt or an integration's server URL), after which the
  new package's page takes the rest, its files included.
  - A local integration (one that ships its own MCP server) is written in the editor or imported
    (`.afps`).
  - An integration is also added from an MCP server URL, the hand-off's first card (`onFromUrl`):
    one page, `pages/integration-from-mcp-url.tsx`, whose steps (`components/integration-wizard/`)
    appear in turn, each heading taking the focus; nothing of it is stored but `?package=<id>` once
    the package exists, and the step is read from the package (`integrationWizardStep`).

## 10. Feedback

- **Errors**: never `err.message` on screen. `errorMessage(err)` inline, `<ErrorState error>` in a
  panel, the global mutation toast for a failed write (no `onError` that toasts again,
  `lib/mutation-error.ts`). A refusal is worded by its `code` (`apiError.<code>` in
  `locales/{fr,en}/common.json`). A raw server payload (JSON, an English sentence) never reaches the
  screen: a 403 `forbidden` carries only an English `detail`, so it is one sentence of ours (« Vous
  n'avez pas les droits nécessaires pour cette action. Vos droits sont détaillés dans Paramètres ›
  Moi ici › Mon accès. »).
- **What ended a run** is stored verbatim (an English platform line, a model provider's JSON body);
  a screen shows it through `runErrorText` (`lib/run-error.ts`), never `run.error` as is.
- **Toasts**: `sonner`, through the shared `Toaster` (`AppToaster`). A failure, or a result the
  screen does not show. No success toast where the row or the field already shows the change.
- An expected refusal that asks for a choice (a 409 naming candidates) is a form state with the
  choice, not « Erreur d'enregistrement » and not a fault: an `info` alert per integration, said by
  `ScheduleConnectionRefusals`. A schedule's Save refused that way is toasted with a link to its
  Connexions, where the answer is (`ScheduleConnectionAnswer`).
  - It names whose connection and which integration by its display name, and says why the server
    cannot decide (« Choisissez la connexion Telegram pour e2e-C Membre » / « e2e-C Membre a
    plusieurs connexions Telegram. Une planification se lance seule : elle ne peut pas demander
    laquelle utiliser au moment de l'exécution. »); the choice is the connections cell under it.
  - A refusal that is a fault (a connection the identity no longer reaches) is the one destructive
    list. Any other refusal puts the control back on the stored value and is toasted, with no inline
    error under it (`ActorSelect` in a schedule's identity).
- **Tooltips** explain an icon or a disabled control, never carry the only copy of information. They
  are `Tooltip`s of `@appstrate/ui/components/tooltip` under the one `TooltipProvider` at the app's
  root (`main.tsx`; `test/render.tsx` mounts it for the no-DOM tests). It sets no delay, so every
  tooltip takes the primitive's default. A component never mounts its own provider; the one
  exception is the sidebar primitive, whose provider makes the collapsed sidebar's labels instant
  (`delay={0}`). A disabled control gets its reason through `DisabledReasonTooltip`. A short
  explanation that a phone must reach too is an `InfoTip` (`@appstrate/ui/components/info-tip`): an
  ⓘ button that opens on hover, on a tap or on a key press, since a touch never hovers.

## 11. Roles and permissions

- Same navigation for every role; what a role may not do is said where the content would be:
  `RoleLimitNotice` (`components/role-limit-notice.tsx`) in a section, a rail item with a lock.
- A role refusal has one form (`roleRefusalText`): the role named, the smallest preset keeping its
  rights and adding the need (catalogue readable), whom to ask (space admin; org admin for a
  personal space), and « Voir mon accès » to `/o/<org>/me/access?spaceRights=<id>`.
- The « view as » preview (`ViewAsBanner`) is on every shell and on a refusal with no shell around
  it (the chat), and the product tabs judge the persona on its grants alone (its own conversations
  do not count).
- « Prévisualiser » on a role's row opens the preview dialog already set to it
  (`lib/view-as-preset.ts`): a space role, in the current space with that role; the Member, in the
  current space when it is open, with the role that space gives its members (a Member reaches open
  spaces unasked); the Guest with no space (it reaches only what it is assigned). A chosen radio or
  select value reads as chosen (foreground colour): the global `button` and `label` base is muted,
  so a `Select` in a dialog sets `text-foreground` itself; only an unavailable option is greyed.
- An action the role cannot perform is **not offered**. When it must stay visible to explain itself,
  it is disabled with its reason (`DisabledReasonTooltip`,
  `components/disabled-reason-tooltip.tsx`); a table row whose actions are out of the caller's reach
  keeps its « … », disabled with the reason (`TableRowActions disabledReason`). Never a button that
  ends in a 403 toast.
- A row's controls (a connection's rename and share, a model credential's edit, test, delete and
  reconnect) follow the row's `allowed_actions`, which the API computes for the caller; never
  re-derive them from permissions and ownership in the component.
- A choice lists only what the caller may pick (an actor who can run agents, a connection the actor
  can reach).
- Who reaches a route is declared once in `lib/route-access.ts` and enforced by `RouteGate`; read
  permissions with `usePermissions().can(...)`. A package's Studio page (`readsAcrossSpaces`) opens
  where some space of the reader's grants its read, whatever the space in the address: its content
  answers from any space where it is placed (RBAC spec §6.8), and what it does in the working space
  gates itself there. A route the caller may not open says so (`NoAccessState`, in a small dialog
  when it is the catalogue, which has no pane to sit in); a route that does not exist here (module
  not loaded, team-space page in a personal space, an address that matches nothing) says so too
  (`UnavailableState`, `NotFoundPage`). Never a silent redirect. The « view as » preview
  (`components/view-as-banner.tsx`) cannot be dismissed.

## 12. Files, editors and content

- **A file shown anywhere** (run deliverable, the file's page, chat side panel) wears `FileArtifact`
  (`components/file-artifact.tsx`, on `packages/ui/src/components/artifact.tsx`) around `FileViewer`
  (`components/file-viewer.tsx`, by the server's `preview_kind`; its HTML sandbox is `allow-scripts`
  only, never loosen it). A file list is `DocumentListPanel` (table, cards or compact list); every
  row opens the file's one page, the reader (`pages/file-reader.tsx`,
  `/o/<org>/s/<space|all>/files/<id>`, built by `fileReaderPath`), never a modal, from every list
  and every space.
- **A package's files** are one explorer, the sheet's Fichiers tab (`components/package-files/`:
  `FileTree` is a virtualised WAI-ARIA tree, `PackageFilesView` the editor). Edits stay in the
  package draft until the save bar sends them in one write; `useUnsavedChanges` blocks navigation
  while dirty.
- **An agent's input and output schemas** are edited one way: `SchemaFieldList`
  (`components/agent-editor/schema-field-list.tsx`, a table and a modal at `?field-input=` /
  `?field-output=`), in the sheet's Définition.
- **Code and JSON editors** are Monaco, only through the lazy facade `components/monaco/index.tsx`
  (`CodeEditor`, `CodeDiff`: the one theme and base options; self-hosted, never import
  `monaco-editor` elsewhere). `JsonEditor` for a JSON value, `package-editor/content-editor.tsx` for
  typed text (it owns its text from mount, push new text by remounting with a `key`),
  `DraftDiffView` for a diff.
- **Read-only data**: `JsonView` (collapsible tree with copy), `Markdown`
  (`components/markdown.tsx`, lazy), `TranscriptBlocks` (`@appstrate/ui/transcript/transcript-view`)
  for a run's transcript: plain props over transcript blocks, only those near the screen mounted once
  there are many (`TranscriptScrollContext` names what scrolls), its words read from
  `TranscriptTextContext` (the `chat` namespace's `tool.*` and `transcript.*` keys).

## 13. Chat

### Frame

The chat is `@appstrate/module-chat` (UI in `packages/module-chat/src/ui/`, built on assistant-ui).
Its lightweight `@appstrate/module-chat/conversation-skeleton` is shared by the route fallback and
the history wait. The chat sits inside the shared shell (its list: `modules/chat/chat-sidebar.tsx`).
Its sidebar's width and resizing are the shell bars' rule (§2, « Shell bars: one width, resizable
»).

The list's date groups fold from their heading, a button with `aria-expanded` whose chevron turns
when folded and which fills on hover under a fine pointer; its text is 14 px on touch and 11 px
under a fine pointer. A folded group holding the open conversation still shows that one row under
its heading, the others hidden (as Slack does); folded groups are remembered per browser
(`appstrate:chat:collapsedGroups`). Search results are never grouped, so never folded.

« Mon assistant » (`modules/chat/assistant-page.tsx`, `/o/<org>/s/<space>/assistant`) is a page of the
Studio, first of its Réglages (§3), and the chat leads there from its composer's settings panel: a last
row, « Réglages de l'assistant », under a rule, as the rows above act on the conversation alone. The
row is a link the host gives (`ChatHost.assistantSettings`). Text and model wait for one save bar;
skills and the memory switch apply at once; what the agent's own pages change is read-only here, with
the way there. Its integrations are one section, the same list for the chat, the schedules and the
launches (`assistant-integrations.tsx`): the tools of each, « Requise » (`RequiredBadge`) and its
status (`IntegrationStatusBadge`) as on the agent's Connexions tab, where each row leads. « Sans vous »
holds the schedules alone. Which lists show the assistant: `docs/architecture/ASSISTANT.md`.

The chat uses `@appstrate/ui` primitives and the host's `t` (`chat.json`), it cannot import from
`apps/web`.

The list holds the conversations with the assistant and those with agents, in one order. An agent's row
has the agent's icon before its name, then the space's tile and its state, on one line. One with no name
goes by the agent's and its last run's number. Both kinds have the same « … » menu
(`ConversationActionsMenu`, `thread-list.tsx`): an agent's opens « Ouvrir dans Runs » in place of the
context panel's views, and says « Retirer du chat » in place of « Supprimer », since its runs stay in
Runs. Only the assistant's conversations count in the badge of **Chat**: a run left unread is counted by
**Runs**.

### The Journal and the chat

What one shows of a thread, the other shows, but for this list:

| Difference                                                                                | Where          | Why                                                                                               |
| ----------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| « sous-run » / « sous-agent »                                                             | Journal / chat | Each page's own word                                                                              |
| « Run #58 », after its duration and status, at the right end of the row under a reply     | Journal        | A thread there is made of runs                                                                    |
| The thread opened on a run others follow, the number of the page's in `text-primary`      | Journal        | Its address is that of one run, the chat's that of the conversation                               |
| An agent's answer in a frame                                                              | Chat           | In a run, the parent agent reads it, not the person                                               |
| The line saying what the conversation waits for, under the last reply                     | Chat           | A run does not end before its sub-runs                                                            |
| The cards that take the conversation up again: a connection to make, a settings proposal  | Chat           | A run holds no connect link (`RUN_TREES.md`) and proposes no settings; nothing there would resume |
| `＋` names the agent's file fields, « Paramètres » its other fields                       | Journal        | A run takes the input its agent declares; the chat's files go to the reader's space               |
| « Épingler » on a skill read                                                              | Chat           | A skill is pinned to a conversation                                                               |
| The tint of the action whose page is open                                                 | Journal        | The page beside it holds several runs; the chat's panel leads back with « Voir dans le fil »      |
| The way to the Trace: « Trace » under a reply, the panel's tab                            | Chat / Journal | The chat's Trace holds every reply, a run's its own                                               |
| In the Trace, a launched run on a line that opens the agent's page, its work not under it | Chat           | The panel has a page for each agent                                                               |
| In the Trace, the system instructions                                                     | Journal        | A message's run records none                                                                      |
| « Supprimer » on a memory written                                                         | Chat           | The memory is the person's own; a run's is its agent's, managed on the agent's page               |

A conversation with an agent is one thread in two places: the chat page draws it
(`modules/chat/agent-conversation.tsx`) with the run page's own thread, box and panel, so none of the
« Chat » lines above holds for it. The place alone changes this:

|                               | In the chat                                              | On the run page                                                            |
| ----------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| Address                       | The conversation's, which a message sent leaves as it is | A run's, which follows the last one sent                                   |
| Sidebar                       | The list of conversations                                | The Studio's                                                               |
| Opens on                      | Its end                                                  | Its end, or the run of the address when others follow it                   |
| Ends on                       | Its last message                                         | The last run under the address's, whoever sent it                          |
| Versions                      | None: it is one branch                                   | « 1 / 2 »                                                                  |
| Duration, status, « Run #58 » | No                                                       | At the right end of the row under each reply                               |
| « Trace » under a reply       | Opens that run in the panel, which starts closed         | Same panel; that of another run selects it                                 |
| « Relancer »                  | Under the last message, if its run never started: no box | In the header, once the run ended                                          |
| The way to the other place    | « Ouvrir dans Runs »                                     | « Ouvrir dans le Chat » on a message of it, else « Discuter dans le Chat » |

« Discuter dans le Chat », on a run's page, leads to `chat?run=<id>` (`agent-conversation-start.tsx`): the
same page, on the branch that ends on that run, titled by the agent's name, with nothing in its « … » but
its space. Nothing is stored before its first message is accepted; the conversation's own address then
takes the place of that one, and nothing on screen is drawn again.

« Relancer » in the chat (`message-rerun.tsx`) sends the same message again at one click, with no form: to
reword it, the reader goes through « Ouvrir dans Runs ». Refused, it is disabled with the reason, in the
words of the run's page (`useRerun`).

**A new conversation has a recipient**, until its first message is accepted, on the line « À : » at the
head of its box (`recipient-line.tsx`): « Mon assistant », or an agent with its icon. It opens a
searched list, the assistant first, then the agents by name; in « Tous les espaces » each has the tiles
of its spaces, and the line names the space of the agent chosen. With no agent to offer, there is no
line; when the agents could not be read, it stays, and the list says so with « Réessayer »
(`RetryAlert`).

- Choosing one changes the address (`chat?agent=<id>`, with `&space=<id>` in « Tous les espaces »), which a
  reload keeps. An agent offered in several spaces asks for one first (`useMessageSpace`, §9).
- The text and the files go along, the fields of the agent left do not. What was named with `/` becomes its
  plain name. A file uploaded in the space of the one left waits for « Ajouter dans X ».
- Before the first message, the agent's icon, name and description stand over the box, laid out as the
  assistant's greeting (`AgentWelcomeFrame`), and the readers' line under it. The box asks for the files
  of the required fields too; one joined to the message fills none of them. It has no `/`, tools nor
  model.
- An agent its reader cannot write to there is said not to be available, with « Nouvelle conversation » in
  place of the box: the page never falls back on the assistant.

The « Actions » menu of an agent's page has « Discuter dans le Chat » too (`use-agent-actions.tsx`), after
« Lancer avec options… »: the address a choice in the line gives, the space asked in the same step.
It is absent where the agent cannot be written to. « Lancer » stays the page's one button.

In the chat, the box asks for the focus; on a run's page it does not. The thread goes to its end for
what its reader sends; a run that comes from elsewhere moves nothing.

### The thread

A reply is drawn by the run Journal's own renderer (`ChatReply`, `chat-reply.tsx`, over
`transcriptBlocks` and `blockRenderer` of `@appstrate/ui/transcript`): one rule for activities,
steps and runs in the chat and the Journal, the chat filling only its slots (its call lines opening
the context panel, its breakouts, its runs). What the model writes is drawn by one component,
`ModelText` (`@appstrate/ui/transcript/model-text`), in the app's `Markdown`: what is there at first
at once, what comes after typed a few characters a frame, whole under reduced motion. It opens the
files its host lists (`TranscriptFilesContext`): the conversation's in the chat, the run's own in the
Journal. What the assistant does between two texts is ONE line (`ActivityGroup`,
`@appstrate/ui/transcript/activity-group`, drawn with the primitives of `activity-line.tsx`): its
reasoning and its tool calls are a group from the first step on, folded from one call on, so a
second call changes nothing but the label.

While it ends the running turn it is open, its steps appearing one by one, when the reader follows
the turn's activity (Compte › Apparence › Chat, the Account shell, per user, off by default), and
folds once a text follows it; off, it stays folded on its status line. The reader's click takes the
fold for good. The line has neither box nor lead: its label starts on the column's edge from its
first frame (the steps inside keep their icons).

While it ends the running turn it names the step in progress, in shimmering text (`.shimmer-text`,
plain under reduced motion): of several calls, the last one that runs. Settled, it counts its calls,
one or more (« 1 consultation », « 3 consultations · 1 action »), failures in words after them (« ·
1 erreur »); while the model thinks after a call, the count stays (« 1 consultation · réflexion… »).
The glyphs of what its calls act on (an integration's logo, an agent's tile) follow the label from the
first call made, running as settled: each once, « +N » past three.
Reasoning alone reads its first line. The thread names, the context panel details: a reasoning reads
in place, once clicked, a call never unfolds in the thread.

A running turn has at most ONE loader, the spark (`Spark`, four coral balls swapping diagonals, pure
CSS, `.spark` in `styles.css`, still under reduced motion), and the clock with it, from 1 s, counted
from the person's message (`turn-loader.tsx`). It says that the assistant itself works, where it
works, and is absent when what is drawn already says so (`workPlace`, `transcript-rows.ts`):

| The turn                                                                       | Loader                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Thinks, writes calls, runs calls, thinks after them                            | At the end of the activity's line                     |
| Has drawn nothing yet, goes on from an ended agent, a message or an error      | In the row under the reply, « Réflexion en cours… »   |
| Writes its text                                                                | None; in that row once the text has not grown for 2 s |
| Waits for agents, for an answer to its question, for an external tool's result | None: their line or their card says it                |

A call running beside an agent keeps the loader on its own line. A run nested in the thread has none:
its lines shimmer. The loader comes after everything on its line and the clock last, so nothing moves
as it counts or leaves. The clock is the turn's, not the step's: an entry carries no time.

Under a reply stands ONE row (`TurnFooter`, `@appstrate/ui/transcript/turn-footer`), at one height
from the reply's first frame to its last. While the turn runs it holds `WorkingStatus`, the turn's
only status region: the loader when it stands there, else nothing to see; assistive tech hears the
step in progress there, wherever the loader is. Settled, the row holds `TurnSignature`: the model that
answered, « Copier » when the reply says something, and « Trace », which opens the panel's Trace on that
reply and is tinted while it is open there (`useReplyTrace`). So the end of a turn moves nothing. Under
the person's message stands `UserTurnFooter`: « Copier », « Modifier » and « Réessayer », then the
versions. The run Journal draws both rows with the same components, without « Modifier » nor
« Réessayer », and waits with the same `ExchangeSkeleton` (`@appstrate/ui/transcript/turn-skeleton`).

When the assistant goes on by itself, on ended agents or on the answer to a change it proposed, the
two replies read as one. The row of the first stays, at its height, and says why (« Reprise ·
Rédacteur · succès », « Reprise · Réponse à la modification ») in place of the model: the
last reply signs for all, unless another model answered it. While the conversation waits for its
agents, « L’assistant reprendra quand l’agent aura terminé. » stands where the row to come will. A
run's Journal has no such line: each run there says which it is and signs for itself.

Opened, a group without a call is the text of each of its reasonings (`ReasoningText`) under its
line, with no second line repeating the label; from its first call on it is a rail of steps of the
same height: a reasoning (`ReasoningBlock`, led by a brain) is then a line of its own that opens its
text under it, a call (`ToolCallLine` given `onOpen`) is a button, darkening under the pointer like
the group's trigger, that opens its page of the context panel, its raw input / output there.

A failed call is marked, not told: no red border or lead icon, no message under its line, and a
small red cross (`FailedGlyph`, named « Échec · HTTP 404 » for assistive tech) ends the line; only
what ends the turn stays red. An error or a warning of the platform is a line of its own, a warning's
sentence whole and at the size of the text, its icon on the first line (`TextBlock`); its
routine steps are in the run's Trace alone. The turn's own failure is the message's error, never a
step. The panel locates a call or a run back in the thread (« Voir dans le fil »,
`revealThreadItem`): a call's group opens and its line is ringed. What needs the reader stays in
view under the line whatever the fold: a connect card, a launched run's offers, a created package's
link, a read skill's chip, a memory written, changed or deleted (`MemoryLine`: one line, a
structured value named by its key alone, « Supprimer » beside a memory the latest reply wrote), a
change the assistant proposes.

The change card (`modules/chat/proposal-card.tsx`) reads its content from the server, never from the
model's text: the reason, every setting before and after, then « Appliquer » and « Refuser ». Answered,
the card stays as it was, on a later visit too: the same lines, the two buttons `disabled`, and a badge
beside its title in a row that already had its height. The thread does not move, and the conversation
goes on under the card. Only an answer that did not count adds a line, under the buttons (out of date,
or given in another tab).

A question of the assistant is a card in its reply (`question-card.tsx`): « L’assistant vous pose une
question », one bordered list per question (real radios or checkboxes, the person's own words as its
last row), « Répondre » and « Passer ». A card taller than the thread shows from its head. One question
with one choice to make is answered by the click on it; from the keyboard a choice is only taken,
since the arrows go through all of them. The composer stays usable, its placeholder says it answers
the card. Answered, the card stays the form it was, `disabled` and filled with the answer: the thread
does not move when the person answers. The answer is also a message of theirs, with « Changer la
réponse ». Answered in another tab or by a plain message, what was being typed in it goes to the
composer. What asks and what is answered are drawn by `packages/ui`, for any page: `QuestionForm`
(`question-form.tsx`) gives a reply and never sends it, `GivenAnswer` (`answer-lines.tsx`) reads the
questions with their answers, never the text the model reads.

The question asked is the one the run's `question_asked` step names. Any other was never asked:
refused, cut with its message, or whose refusal was lost. Neither the thread nor the Journal draws it
(`transcriptBlocks`), and both Traces keep its call, failed or interrupted. Before that step is read,
only the last message of a run may show a question, out of use: the loop goes on from a question it
refused, never from the one it asks.

The question of an agent the assistant launched is the same card, under the agent's line: its title
names the agent, and a note above the buttons says that the agent wrote it, never to be answered with
a password, a key or a code. It stays open past the messages that follow, and the composer does not
answer it. The reply is a message of the person as well; once the agent went on from it, that message
offers only its versions. Answered in the conversation or no longer waiting, the card says so under
its form, out of use. The agent's line reads « en attente de réponse », then « question posée ».

Under one's own message stand « Copier », « Modifier le message », « Relancer » and, with several
versions, the switch « 1 / 2 » (`MessageVersions`), the same under an answer
(`own-message-actions.tsx`); none of the last three while a message runs, nor under what was asked of
a run the conversation replies to, which is no message of its own. An edit takes the bubble's place,
in the message box. « Ce qui a déjà été fait depuis reste fait. » shows before sending, and
« Relancer » then asks to confirm in place, only once a tool acted, an agent was launched or a file was
published after the message. A version shown keeps the message where it was on screen and the focus on
the switch. On screen it is a « version », never a branch.

An external tool, one the caller of the run executes, never joins an activity: its call, and the
result that opens the next run, are each a frame of their own (`ExternalToolBlock`, led by a plug),
titled « Outil externe · name », its values in view with nothing to open. A badge says where it
stands: « Appelé », « Résultat attendu » (the only one that asks for something, in the warning tone),
« Résultat reçu ». What the transcript cannot tell, the run of the other half and who provides the
tool, is the host's to give (`externalTool`); a nested run says neither. « Résultat » is what a tool
returned, « réponse » what the agent says. A result is what the run was given: it follows the system
instructions, and is counted among the messages, never the tools.

### Runs in the thread

A run a call launched or names is drawn as that run, never a step of an activity, by the same
component in the chat and the Journal at any depth (`NestedRunBlock`,
`@appstrate/ui/transcript/nested-run`; the chat's slot is `chat-run.tsx`): an activity-like header
(the agent's name, shimmering while the run goes, its glyph, a chevron, the run page's link), then
the figures of what it is at (`runSummary`, `run-call.ts`): « Terminé · 1 min 12 s · 14 outils · 3
sous-agents (1 échec) », « En cours · 2 sous-agents » in flight (« sous-runs » on a run's page,
`runsAs`).

The run's row says it (`RunFacts`, given by the host), its agent's name included; the call and the
transcript stand in for what no row tells. The runs one message launched stand in one frame under a
header of their own (`RunsTogether`, `runs-together.tsx`: how many went together, how many are over
once each is known, how many wait for an answer, how many failed); a lone run has no frame.

Both lines (`RunHead`, `run-head.tsx`) stack under 36rem of their OWN width (`@container/run`: a
phone, a run nested in a run, a thread beside its panel): the name keeps the first row with the
controls, whole up to the width left, and the figures go under it, breaking between two of them; the
frame's counts go under its title once they do not fit. On one line the figures give way before the
name.

Folded by default; unfolded, it reads the run's transcript from then on and draws it with
`TranscriptBlocks`, in the flow of the transcript holding it (it scrolls with it: no height cap, no
scroll of its own). It reads « en cours » only while something says it goes (the host follows it,
its call is still running, the transcript around it runs) and its own transcript has not ended; a
stored launch `pending` alone says nothing. A transcript that could not be read in full says so
under its lines, with « Réessayer ». A run already open higher up is not opened again inside itself
(`OpenRunScope`): its body says so, its page still linked.

A run that failed or timed out ends its header with the cross; a launch that failed before any run
existed says « Échec du lancement » with the cross and nothing to open, one cut before its answer «
Lancement interrompu »; a run the reader cannot read says so and opens nothing. Under the header,
muted, on the column's edge: the run's files, as they are published (the Journal's `file_published`
steps announce each one).

### Surfaces and running agents

The model picker is `model-select.tsx`, whose list is the shared `ModelPickerList` (section 5).

The thread sits on the canvas, surfaces on it are white cards, and heights hold across states (no
jump).

Agents outlive the turn that launched them, so a conversation has two states that never share a
sign: the assistant answers (the spark, in the thread) and agents go (primary, `active_runs` of the
conversation, those it launched itself). The second shows wherever the reader is, the panel closed
or not: a band (`RunningBand`, `components/running-band.tsx`, the Journal's too) stands on the composer
with how many go and since when, « Détails » unfolding three of them, then a link to the Agents tab
(`running-agents-band.tsx`); the panel's closed toggle counts
them; the conversation's row in the list counts them once no turn runs (its spinner is a turn's, its
dot an unread reply's). Under the last reply a line says what the conversation waits for, while no
turn runs. The composer sends all along.

### Context panel

A page's side panel is one component (`components/side-panel/`): the page brings its tabs, its pages
and its state, never a frame of its own.

- **Docked** (`SidePanel`, where the window has room for the sidebar, the page and the panel,
  `PANEL_DOCKS`; else it is the sheet of a phone): at the right of the window, its whole height, on `bg-card`
  behind a `border-l`, no radius, no shadow, no margin. The shell's header and the page stand in what
  it leaves. Closed, it takes no room; docked or a sheet, its content is drawn until it has slid out
  and is then gone: a closed panel reads nothing.
- **Band** (`PanelBand`): `h-header` high, level with the shell's header. The tabs (`PanelContent`: a
  muted pill under the selected one, the count beside the name), or a page's way back and its
  actions; then Enlarge and Close. Past the panel's width the tabs scroll sideways.
- **Enlarged**, it covers the whole page beside the sidebar, header included. The page keeps its
  layout and its scroll under it and is `inert`; the band first says what the panel is about, since
  it covers the page's title (a run: its agent's tile and name, its number, its status,
  `RunPanelSubject`); Enlarge becomes « Réduire ». It is never remembered.
- **One left edge**, 16 px in, at every width: the tabs' text, the way back, titles, sections, lines,
  a table's first cell. Rules, lines, tables and files run edge to edge; what is read as text stops
  at a width of its own (`PANEL_TEXT_CLASS`), never centred. Room is spent on columns: a section lays
  out its facts and its figures by its own width (`@container/section`).
- **On a phone** the same content is a sheet, whose band ends on Close alone. It slides in when it
  is opened, never when the page arrives with it open.
- **Its button** (`SidePanelToggle`) is in the header only while the panel is closed. The focus goes
  to the panel as it opens from it, and back to the button as the panel closes.
- **From the panel to the page** (`reachPage`): what a control of the panel does in the page waits
  for the page to be in reach, the panel back to its normal size or the sheet closed.

A line opens a PAGE over its tab (`PanelPage`). Its band holds the way back, named after what is
under it, and the page's actions; its title and its sections scroll under it. Pages stack; what they
cover stays mounted and hidden (`<Activity>`), so the way back finds the search, the unfolded lines
and the scroll as they were. The focus goes to a page's way back as it opens, then returns to what
opened it, in the panel or beside it, else to the shown tab, which also takes it when another run's
content replaces the control that had it (`usePageFocus`).

**A list and its detail** (`PanelColumns`): from 680 px, enlarged or not, the panel holds a list and
what is read of its active line side by side, the list on the left. Narrower, the same thing is a page
over the list. The state is one, a page of the stack in both: `besideList` says which pages stand
beside their list, and crossing the width moves nothing else. The detail is the page's own component
without a way back (`PanelPage` with no `nav`): its title stays in view, its actions at the end of the
title. Never choose between the two by hand (`usePanelWide` is for what the list itself does).

A link drawn by a package, which knows no router, is a plain `<a href>`: `useInAppLinks`, on the root
of the run's page and of the chat's, follows it without a reload.

The run page's (`run-detail/run-panel.tsx`) has three tabs, named by the address: « Vue d’ensemble »
(no hash), « Résultats » (`#results`), « Trace » (`#trace`, `?entry=`). It opens as the reader last
left it, on the Overview at first; on a phone it starts closed. An address that names a tab opens it
without changing that choice, and once it has slid out the address names none. Its pages are a line
of the Trace and a file; the address of a line opens its page, unless the link asks for the
line alone (`RunPageState`). The usage of the Overview says what the run cost, then with its sub-runs,
then « Coût de la conversation »: every run of the thread shown with its sub-runs, whichever is
selected, once the thread holds two (`spendOfTurns`). The chat's panel of an agent conversation says
the same. A line takes the place of the one shown: the band stays, with the focus.
`RunPanelFrame` is its frame, the skeleton's too: the panel is drawn from the first frame when it
will be open, with the blocks of the tab it opens on.

The chat's (`modules/chat/conversation-sidebar.tsx`) starts closed and has four tabs, each named by
its text: Agents (how many, and how many of them go) and Files (how many), then « Infos » and
« Trace ». Nobody having chosen, it opens on the first that holds something; what happens while it is
open never moves the reader to another tab. Its pages are an agent of any level, a file, a line of a
Trace, the reader's access. What the thread opens (a call, a run, a file) is the same page, over
its own tab. « Voir dans le fil » is for what the thread draws: a call of the assistant, an agent it
launched itself. Going to another conversation ends the enlargement: its thread is what is asked for.

On a line the chevron (`UnfoldLead`) only ever unfolds, the rest of the line only ever opens its
page. Agents (`conversation-agents-tab.tsx`) lists the runs the conversation launched, five
sub-agents under a line once unfolded, those that go, those that failed, then the others, and a link
to its page, which lists them all in the order they were launched. A line's facts say what matters at its stage: what failed, is over
and is left while its sub-agents go, its duration and its tree's cost once done, its failure in red.
A line is its name and its facts, one line of text each, cut at the end: what matters least comes
last. Its space is the tile alone, which its page names. Files (`conversation-files-tab.tsx`) says
of each file, on the same two lines, its size and the agent that produced it, or that it was
attached.

Past ten rows both lists have the same tools (`panel-list-toolbar.tsx`): a search and filters stuck
at the top, asked of the server, and groups by date with the conversation list's own headings
(Agents puts those that go in a group before them). A search or a filter over Agents is a flat list
of every level, each sub-agent naming its parent.

An agent's page (`conversation-agent-page.tsx`) is its run's: under its title, the three tabs of a
run's page, drawn by the same component (`RunTab`, `run-detail/run-tab.tsx`) in the agent's own space
(`ReadSpaceProvider`). It opens on the Overview; a sub-agent of its tree, a line of its Trace and a
file open as pages over it.

« Infos » (`conversation-overview.tsx`) is what the conversation is: how full its context is and
how often its history was summed up, its model and tokens, its integrations, its cost, then a line to
the page of the reader's access, then its details. An unsaved conversation has the access alone.

« Trace » (`conversation-trace-tab.tsx`) is a run's Trace for the whole conversation: each message of
the chat is a run of the person's assistant, so its lines stand under a heading, « Réponse 2 », what
was asked, how long it took, in the order of the thread, a rule between two. They are read as the open
chat holds them, the turn in flight included, else as stored
(`@appstrate/module-chat/conversation-trace`, `live-conversation`). It opens on the reply whose
« Trace » was pressed, else on the last one, at its end while that one is written. An agent the assistant launched is one line, its calls and its
duration, which opens the agent's page: its own lines are in its own Trace. The page of a line is that
of a run's (`LinePage`, `run-detail/line-page.tsx`), its reply and its date for facts, « Voir dans le
fil » in the band of a call and the agent it launched under its title; its arrows go through every reply.

The panel's width is one for every tab and page, from 360 px, which holds the tabs of a run and of the
chat, to 60% of what is beside the sidebar, 480 px of it left to the page (`PAGE_WIDTH`) while the
panel is wider than its narrowest, remembered per browser for each user of the panel (`createPanelWidth`): by default 400 px in the chat
and 440 px on a run's page, or 45% of what is beside the sidebar where that is less. Every such width, the sidebar's included, is a `createPanelWidthStore`
(`stores/panel-width-store.ts`). `PanelResizeHandle` (`components/panel-resize.tsx`) is the one
resize handle for a panel's edge: `edge="left"` for a panel that grows leftward (a side panel),
`edge="right"` for one that grows rightward (the shell's sidebar). The arrow pointing past the edge
widens the panel, Home and End go to the bounds, a double-click restores the default.

## 14. Modules and feature gating

A surface served by an optional module reads its flag: `useAppConfig().features.<flag>` (`chat`,
`webhooks`, `oidc`, `billing`, `mcp`). Without the module the entry leaves the screen (a settings
section, a nav item, a tab); it never opens on a 404. A route that needs a module says so in
`lib/route-access.ts` (`feature`).

## 15. Text

- French by default, English mirrored: every string through i18next (`locales/{fr,en}/*.json`, flat
  dotted keys), aria labels and placeholders included. No literal French or English in a component.
- `locales/test/locale-keys.test.ts` fails on a key missing in one language, a key no source
  references, and a key built at run time outside its allow-list of prefixes: use a map of literal
  keys.
- Plurals with `_one` / `_other` and `count`; never « fichier(s) ».
- French copy: no em dash and no double dash (comma, colon, parentheses); sentence case; « 1
  problème », not « 1 problèmes ».
- « Espace de travail » (workspace) in the UI, never « application », except an external OAuth
  application.
- No development wording in the product (« à brancher », « dev », TODO).
- A permission is always named by its sentence (`lib/permission-labels.ts`: `permissionLabel`,
  `permissionResourceLabel`), in the matrix, in the pickers (`ScopeMultiSelect`) and in badges,
  never by its wire string (`agents:share`).

## 16. Motion

Duration and easing tokens live in `styles.css`: `duration-fast` (150 ms) for every exit, tooltip
and hover, `duration-base` (250 ms) for a surface opening, `duration-slow` (400 ms) for a sheet,
`ease-surface` for anything that moves. A surface opens on `base` and closes on `fast`; an anchored
one grows from its trigger (`origin-(--transform-origin)`). Reduced motion is handled once in
`@layer base`: do not add per-component handling, and a looping movement uses
`motion-reduce:animate-pulse`. No animation library.

## 17. Responsive

Every screen at 390 px:

- No horizontal page scroll; a grid has a single-column variant (`max-md:grid-cols-1`,
  `lg:grid-cols-…`; a card grid is `CardGrid`).
- Header actions wrap (`PageHeader wrapActions`: the group of badges and buttons wraps under the
  title as a whole).
- A page's primary deed and its « Actions » trigger shrink to their icon below `sm` (the trigger's
  is « … », drawn beside its label from `sm` up; `TOOLBAR_PHONE_ICON` + `TOOLBAR_PHONE_LABEL`, the
  label kept as the accessible name) so the title row stays one line.
- The sidebar becomes a sheet.
- Below `md` a rail shell's rail is not drawn, one rule for the settings and the catalogue: an index
  (`/o/<org>/settings`, `/o/<org>/me`, `/account`, `/o/<org>/catalogue`; the index's `sectionList`
  trait) stays put and shows the rail's groups as its page (`SectionListPage`: the list of sections,
  the catalogue's kinds with their counts), and the one header's leading « Retour »
  (`data-testid="shell-back"`) leads from a page under it back to that list (« Retour à Paramètres
  », « Retour à Catalogue », a kind's view and filters riding along as the list's links carry them),
  and from a list, a package's sheet or an onboarding step back to Work. No page draws a phone bar
  or a row of kind chips of its own.
- A page's title and its controls share the header's one row at every width: the title is cut, the
  controls fold to their icons.
- A rail split inside a page (`AgentDetailSplit`) folds its rail into a menu sheet
  (`PhoneNavigation`).
- Tabs tighten to `px-2` below `sm` (`UnderlineTabList`) so four of them fit 390 px.

Chat controls have a 40 px minimum touch target. Drawer rows and menu entries use 44 px. Give
neighboring controls their own space, including a chip’s open and remove buttons. Keep actions
visible or reachable from a visible menu on touchscreens in either orientation. The
`desktop-pointer` variant allows denser controls on a wide screen with a fine pointer and hover.
Actions revealed on hover must also appear on keyboard focus.

- Conversation text (composer, user bubble, assistant body and its code) is 16 px on touch and 14 px
  under a fine pointer (`text-base desktop-pointer:text-sm`; code one step smaller: 14 px then 12
  px), so a message keeps its size when sent: the pointer decides, never the width. Editable fields
  stay 1rem on touch (iOS can zoom when focusing a smaller field). Conversation search stays 1rem
  everywhere.
- Use `dvh` when a surface should follow the browser toolbars, or `svh` for a stable height. The
  chat shell and sidebar share `KEYBOARD_VIEWPORT_CLASS`, including the portalled search sheet.
  `interactive-widget=resizes-content` lets supporting browsers resize the layout. When the keyboard
  only resizes the visual viewport, `useKeyboardViewport` supplies its height and offset. Preserve
  pinch zoom.

## Checklist before handing UI work over

- [ ] Uses the pattern of this file for each need; a new pattern added here.
- [ ] Every role: same tabs, locked content explained, no 403 toast.
- [ ] Light, dark, 1440 px and 390 px (and 360 px); nominal, empty, heavy and error states.
- [ ] A screen with a field or a bottom bar: checked with the keyboard open on a phone.
- [ ] fr and en, no literal string, no raw server text.
- [ ] `bun test` and `bun run typecheck` in `apps/web`, `bun run check` from the root.
