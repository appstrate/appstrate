// SPDX-License-Identifier: Apache-2.0

/**
 * Organization and workspace switcher, at the head of the header trail: two columns, the
 * organizations and the workspaces of the current one, even with a single organization; one
 * column, the organization above its workspaces, on a phone only. Clicking another organization
 * switches to it at once, in « Tous les espaces », and leaves the panel open on its workspaces:
 * closing it there keeps that context, picking a workspace narrows it and closes the panel. The
 * current context keeps the tinted fill (and `aria-current`). Every row leads to its own settings,
 * entering its organization or space first. The invitations waiting for the account sit under its
 * organizations, and a dot on the closed control says there is one.
 */
import { useState, type ComponentProps, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useLandAfterOrgSwitch, useOpenOverlayAfterOrgSwitch } from "../lib/modal-route";
import { mayCreateSpaceIn, settingsEntry } from "../lib/switcher-context";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown, Globe, IdCard, Plus, Settings, Star } from "lucide-react";
import { useOrg } from "../hooks/use-org";
import { useOrgSpaces, useSpaces } from "../hooks/use-spaces";
import { spaceRoleLabel } from "../hooks/use-roles";
import { spaceLabel } from "../lib/space-label";
import { orgTile, spaceTile } from "../lib/identity-tile-props";
import { matchesSearch } from "../lib/strings";
import { useCurrentSpaceId, useSpaceSwitcher } from "../hooks/use-current-space";
import { requestScopeChange } from "../hooks/use-unsaved-changes";
import { useEnterSpace } from "../hooks/use-enter-space";
import { useCanCreateOrg } from "../hooks/use-auth";
import {
  useInvitationAnswers,
  usePendingInvitationCount,
  usePendingInvitations,
} from "../hooks/use-invitations";
import { useViewer } from "../hooks/use-viewer";
import { useOverviewMode } from "../hooks/use-overview-mode";
import { usePageSpace } from "../hooks/use-page-space";
import { useContextNames } from "../hooks/use-context-names";
import { routeOf } from "../lib/route-match";
import { holdsOverview, isSpaceEnterable, overviewOffered } from "../lib/space-lists";
import { Command, CommandInput } from "@appstrate/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useSidebar } from "@appstrate/ui/components/sidebar";
import { cn } from "@appstrate/ui/cn";
import { IdentityTile } from "@appstrate/ui/components/identity-tile";
import { PendingButton } from "./app-ui/pending-button";
import { NEW_SPACE_PARAM } from "./space-create-modal";
import { SpaceName } from "./space-name";
import { MY_ACCESS_PATH } from "../lib/role-refusal";

function ColumnHeader({ label }: { label: string }) {
  return (
    <p className="text-muted-foreground px-2 pt-1 pb-1.5 text-[0.72rem] font-semibold tracking-[0.05em] uppercase">
      {label}
    </p>
  );
}

/**
 * A row under a column's list: where one more of what it lists is created, or a page about the
 * column's context. `onPick` replaces the link's own navigation, for a page of a context that is
 * entered first; `divider: false` joins the rule of the row above.
 */
function FooterRow({
  to,
  state,
  label,
  onNavigate,
  onPick,
  icon: Icon = Plus,
  divider = true,
}: {
  to: string;
  state?: unknown;
  label: string;
  onNavigate: () => void;
  onPick?: () => void;
  icon?: typeof Plus;
  divider?: boolean;
}) {
  // The rule sits on a wrapper: on the rounded row itself its ends would curve.
  return (
    <div className={cn("mt-1", divider && "border-t pt-1")}>
      <Link
        to={to}
        state={state}
        onClick={(event) => {
          if (!onPick) return onNavigate();
          event.preventDefault();
          onPick();
        }}
        className="text-muted-foreground hover:bg-accent hover:text-foreground flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm"
      >
        <span className="flex size-6 shrink-0 items-center justify-center">
          <Icon size={15} />
        </span>
        {label}
      </Link>
    </div>
  );
}

/**
 * A pickable row: the pick on the left, the gear to its settings on the right. The gear shows on
 * the row pointed at or focused, and stays on the current one (`pinned`) and on a screen
 * nothing hovers (a touch screen, `hover: none`). `onPick` replaces the link's own navigation,
 * for settings of another context that is entered first.
 */
function PickerRow({
  rowClassName,
  settings,
  onNavigate,
  className,
  ...pick
}: ComponentProps<"button"> & {
  rowClassName?: string | false;
  settings?: { to: string; label: string; pinned: boolean; onPick?: () => void };
  onNavigate: () => void;
}) {
  return (
    <div className={cn("group hover:bg-accent flex items-center rounded-md", rowClassName)}>
      <button
        type="button"
        className={cn(
          "flex min-w-0 flex-1 items-center justify-start gap-2.5 px-2 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
        {...pick}
      />
      {settings && (
        <Link
          to={settings.to}
          onClick={(event) => {
            if (!settings.onPick) return onNavigate();
            event.preventDefault();
            settings.onPick();
          }}
          aria-label={settings.label}
          title={settings.label}
          className={cn(
            "text-muted-foreground hover:text-foreground shrink-0 px-2 py-1.5",
            !settings.pinned &&
              "hidden group-focus-within:block group-hover:block [@media(hover:none)]:block",
          )}
        >
          <Settings size={15} />
        </Link>
      )}
    </div>
  );
}

/** What the reader is on a row, after its name: it yields to the name and keeps its full text in `title`. */
function RowRole({ children }: { children: string | null | undefined }) {
  return (
    <span
      title={children ?? undefined}
      className="text-muted-foreground min-w-0 flex-1 truncate text-right text-xs"
    >
      {children}
    </span>
  );
}

/** « Tous les espaces »'s tile, in the slot a space's sits: it reads even when the name is truncated. */
function OverviewTile({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "bg-muted text-muted-foreground flex shrink-0 items-center justify-center",
        className,
      )}
    >
      <Globe className="size-[65%]" />
    </span>
  );
}

/** The space rows while the listing loads, each in a row's box: tile, name, role. */
function SpaceRowsSkeleton() {
  return (
    <div className="flex flex-col gap-1" aria-hidden>
      {["w-24", "w-16"].map((width) => (
        <div key={width} className="flex items-center gap-2.5 px-2 py-1.5">
          <Skeleton className="size-6 shrink-0 rounded-md" />
          <Skeleton className={cn("h-3.5", width)} />
          <Skeleton className="ml-auto h-3 w-28" />
        </div>
      ))}
    </div>
  );
}

/**
 * The invitations waiting for the signed-in account, under the organizations it already has:
 * drawn only when there is one, each with the role offered and who sent it. Joining is a click,
 * and opens the organization as picking it does (`onJoined`); declining, the quieter action
 * before it, takes the invitation off the list. One answer at a time. The two actions go under
 * the name where the row cannot keep them beside it and leave the name its width: the panel's
 * half-width column, a narrow phone.
 */
export function SwitcherInvitations({
  query,
  onJoined,
}: {
  query: string;
  onJoined: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const invitations = usePendingInvitations().data ?? [];
  const { joining, declining, busy, join, decline } = useInvitationAnswers(onJoined);

  const shown = invitations.filter(({ org }) => matchesSearch(query, [org.name]));
  if (shown.length === 0) return null;
  return (
    <div className="mt-1 border-t pt-1">
      <ColumnHeader label={t("switcher.invitations")} />
      <ul aria-label={t("switcher.invitations")} className="flex flex-col gap-1">
        {shown.map(({ id, org, role, inviter_name }) => (
          <li key={id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-2 py-1">
            <span className="flex min-w-40 flex-1 items-center gap-2.5">
              <IdentityTile {...orgTile(org)} className="size-6" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">{org.name}</span>
                {/* Wraps instead of truncating: who invites is not repeated anywhere else. */}
                <span className="text-muted-foreground text-xs">
                  {t(`switcher.role.${role}`)}
                  {inviter_name &&
                    ` · ${t("invite.from", { ns: "settings", inviter: inviter_name })}`}
                </span>
              </span>
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <PendingButton
                variant="ghost"
                size="sm"
                className="desktop-pointer:h-7 text-muted-foreground h-11 px-2.5 text-xs"
                pending={declining === id}
                disabled={busy}
                aria-label={t("invite.declineOrg", { ns: "settings", org: org.name })}
                onClick={() => decline(id)}
              >
                {t("invite.decline", { ns: "settings" })}
              </PendingButton>
              <PendingButton
                variant="outline"
                size="sm"
                className="desktop-pointer:h-7 h-11 px-2.5 text-xs"
                pending={joining === id}
                disabled={busy}
                aria-label={t("invite.joinOrg", { ns: "settings", org: org.name })}
                onClick={() => join(id)}
              >
                {t("invite.join", { ns: "settings" })}
              </PendingButton>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Where a space is created: the organization's spaces settings, its creation dialog open. */
const NEW_SPACE_ADDRESS = `/org-settings/spaces?${NEW_SPACE_PARAM}=1`;

/** A column's rows: it scrolls past eight of them, under a header that stays. */
const LIST_BOX = "max-h-80 overflow-y-auto";

/**
 * The trigger's box, shared by the live control and its loading placeholder: the sidebar's width
 * from `md` up, its own width below, where the bell and the close button share its row.
 */
const TRIGGER_BOX = "h-11 max-w-full md:w-full";

/** The sidebar's head: the organization and the working space, and the panel that changes them. */
export function OrgSwitcher() {
  const { t } = useTranslation();
  const landAfterOrgSwitch = useLandAfterOrgSwitch();
  const openOverlayAfterOrgSwitch = useOpenOverlayAfterOrgSwitch();
  const { currentOrg, orgs, loading, switchOrg } = useOrg();
  const { isPending: spacesPending } = useSpaces();
  const currentSpaceId = useCurrentSpaceId();
  const enterSpace = useEnterSpace();
  const { switchSpace } = useSpaceSwitcher();
  const { isMobile, setOpenMobile } = useSidebar();
  const canCreateOrg = useCanCreateOrg();
  const overview = useOverviewMode();
  const pageSpace = usePageSpace().space;
  const invitationCount = usePendingInvitationCount();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const {
    currentSpace,
    contextLabel: currentContextLabel,
    names: contextNames,
  } = useContextNames();
  // « Mon accès » speaks of the working space, or in « Tous les espaces » of the one the page is on
  // (none when it has none). The trigger's role is the working space's alone: beside « Tous les
  // espaces » it would read as a role over all of them.
  const accessSpace = currentSpace ?? pageSpace;
  const accessRole = currentSpace?.role && spaceRoleLabel(currentSpace.role, t);
  const closeSwitcherAndSidebar = () => {
    setOpen(false);
    setOpenMobile(false);
  };

  // Spaces of the current organization; shares `useSpaces()`'s cache entry.
  const orgSpaces = useOrgSpaces(open ? (currentOrg?.id ?? null) : null);

  // The trigger's own box (avatar + name), so the column does not move when the org lands.
  if (loading) {
    return (
      <div className={cn("flex items-center gap-2 px-2", TRIGGER_BOX)} aria-hidden>
        <Skeleton className="mr-1 size-8 shrink-0 rounded-lg" />
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3 w-20" />
        </div>
      </div>
    );
  }
  if (!currentOrg) return null;

  const shownOrgs = orgs.filter((o) => matchesSearch(query, [o.name]));
  // "Mon espace" sits above the team spaces, and is called by the reader's own
  // word rather than the French the server stored once (`spaceLabel`): the wire
  // deliberately never says whose space it is (RBAC spec §3.6).
  const shownSpaces = (orgSpaces.data ?? [])
    .filter((a) => matchesSearch(query, [spaceLabel(a, t)]))
    .sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)));

  /**
   * Another organization, in « Tous les espaces » (where the mode is not offered, the working
   * space the resolver enters: the one remembered there, else the default). The page may not
   * exist there, so `useLandAfterOrgSwitch` moves it. The panel stays open on the organization's
   * workspaces, the search cleared so they all show: one more click narrows to one of them.
   */
  const chooseOrg = (orgId: string) => {
    if (orgId === currentOrg.id) return;
    requestScopeChange(() => {
      overview.choose(true, orgId);
      switchOrg(orgId);
      landAfterOrgSwitch();
      setQuery("");
    });
  };

  /** A space of the current organization, which ends « Tous les espaces » there. */
  const chooseSpace = (spaceId: string) =>
    requestScopeChange(() => {
      overview.choose(false);
      switchSpace(spaceId);
      closeSwitcherAndSidebar();
    });

  /**
   * « Tous les espaces » of the current organization: it keeps the working space, and a page that
   * does not hold the mode gives way to the Studio's home, the dashboard.
   */
  const chooseOverview = () =>
    requestScopeChange(() => {
      overview.choose(true);
      if (!holdsOverview(routeOf(pathname))) navigate("/dashboard");
      closeSwitcherAndSidebar();
    });
  const maySpaceWrite = mayCreateSpaceIn(orgs, currentOrg.id);
  /**
   * The pick of settings (or of a creation) in another context: enter it, then open them. Over
   * another organization's settings the page beneath moves to its landing, as a pick does.
   * `undefined` for the current context's, which its link opens as is.
   */
  const settingsPick = (to: string, target: { orgId: string; spaceId?: string }) => {
    const entry = settingsEntry({ orgId: currentOrg.id, spaceId: currentSpaceId }, target);
    if (entry === "link") return undefined;
    return () =>
      requestScopeChange(() => {
        if (target.spaceId === undefined) switchOrg(target.orgId);
        else enterSpace(target.orgId, target.spaceId);
        if (entry === "organization") openOverlayAfterOrgSwitch(to);
        else navigate(to);
        closeSwitcherAndSidebar();
      });
  };
  // The label replaces the visible text, so it carries the role shown after the space's name.
  const switcherLabel = t("switcher.ariaLabel", {
    current: accessRole ? `${contextNames} · ${accessRole}` : contextNames,
  });
  const overviewLabel = t("overview.title");
  // Offered by nearly every listing, so it shows while the spaces load; only their rows wait.
  const offersOverview =
    (orgSpaces.isPending || overviewOffered(orgSpaces.data)) &&
    matchesSearch(query, [overviewLabel]);
  const overviewCurrent = orgSpaces.isPending ? overview.chosen : overview.on;

  const spaceName: ReactNode = currentContextLabel ? (
    <span className="truncate" title={currentContextLabel}>
      {currentContextLabel}
    </span>
  ) : (
    spacesPending && <Skeleton className="mt-0.5 h-3 w-16" />
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      {/* It replaces the whole context, which the coloured avatar and the up/down chevron
          (never a right chevron) say. The workspace stays visible even when there is only
          one: a level nobody ever sees is a level nobody learns. */}
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="org-switcher-button"
            aria-label={
              invitationCount > 0
                ? t("switcher.pendingInvitations", { label: switcherLabel, count: invitationCount })
                : switcherLabel
            }
            className={cn(
              // No hover fill: the chevron answers the pointer, a focus ring the keyboard.
              "group/trigger focus-visible:ring-ring flex items-center gap-2 rounded-lg px-2 text-sm outline-none focus-visible:ring-2",
              TRIGGER_BOX,
            )}
          />
        }
      >
        {/* The organization's tile, the space's as a badge on its corner, a pending
            invitation's dot on the opposite one. */}
        <span className="relative mr-1 shrink-0">
          <OrgSpaceTile surface="sidebar" />
          {invitationCount > 0 && (
            <span className="ring-sidebar bg-destructive pointer-events-none absolute -top-1 -right-1 size-2 rounded-full ring-2" />
          )}
        </span>
        {/* Two lines, each truncating by itself: a long organization name never hides the space. */}
        <span className="flex min-w-0 flex-col text-left leading-tight md:flex-1">
          <span className="truncate font-semibold" title={currentOrg.name}>
            {currentOrg.name}
          </span>
          {spaceName && (
            <span className="text-muted-foreground flex min-w-0 text-xs">
              {spaceName}
              {/* The reader's role there, after the name: it yields to it, as a row's does. */}
              {accessRole && (
                <span className="min-w-0 shrink-[4] truncate" title={accessRole}>
                  {"\u00a0·\u00a0"}
                  {accessRole}
                </span>
              )}
            </span>
          )}
        </span>
        <ChevronsUpDown className="text-muted-foreground group-hover/trigger:text-foreground group-data-popup-open/trigger:text-foreground size-3.5 shrink-0 transition-colors" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="right"
        sideOffset={6}
        // Beside the sidebar the panel takes what the viewport leaves it, never more. Below `md`
        // the primitive draws a bottom sheet, which scrolls: only the popover clips.
        className="w-[660px] max-w-[min(calc(100vw-2rem),calc(var(--available-width)-0.5rem))] rounded-xl p-0 md:overflow-hidden"
      >
        {/* The lists filter themselves (`matchesSearch`); cmdk only supplies the field. */}
        <Command shouldFilter={false} className="h-auto overflow-visible">
          <CommandInput
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={t("switcher.searchPlaceholder")}
            aria-label={t("switcher.searchAriaLabel")}
          />

          {/* cmdk answers Enter for its own items and cancels the key: the rows here are plain
              buttons and links, which it must reach. */}
          <div
            className={cn("grid", isMobile ? "grid-cols-1" : "grid-cols-2")}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.stopPropagation();
            }}
          >
            <div className="flex min-h-0 flex-col p-2">
              <ColumnHeader label={t("switcher.orgsColumn")} />
              <div className={cn("flex flex-col gap-1", !isMobile && LIST_BOX)}>
                {shownOrgs.map((org) => {
                  const isCurrent = org.id === currentOrg.id;
                  return (
                    // Switches to this organization, in « Tous les espaces », and keeps the panel
                    // open on its workspaces. Its gear switches too: the settings it opens are
                    // this organization's.
                    <PickerRow
                      key={org.id}
                      data-testid={`org-item-${org.id}`}
                      aria-current={isCurrent || undefined}
                      onClick={() => chooseOrg(org.id)}
                      rowClassName={isCurrent && "bg-primary/10 hover:bg-primary/10"}
                      settings={{
                        to: "/org-settings",
                        label: t("switcher.settingsOf", { name: org.name }),
                        pinned: isCurrent || isMobile,
                        onPick: settingsPick("/org-settings", { orgId: org.id }),
                      }}
                      onNavigate={closeSwitcherAndSidebar}
                    >
                      <IdentityTile {...orgTile(org)} className="size-6" />
                      <span className="max-w-[65%] shrink-0 truncate text-sm font-medium">
                        {org.name}
                      </span>
                      <RowRole>{t(`switcher.role.${org.role}`)}</RowRole>
                    </PickerRow>
                  );
                })}
                <SwitcherInvitations query={query} onJoined={chooseOrg} />
              </div>
              {/* Whether this user may create one is the server's rule, not a flag. Without
                  the state the create step forwards a user who already has an org. */}
              {canCreateOrg && (
                <FooterRow
                  to="/onboarding/create"
                  state={{ fromSwitcher: true }}
                  label={t("switcher.newOrg")}
                  onNavigate={closeSwitcherAndSidebar}
                />
              )}
            </div>

            <div className={cn("flex min-h-0 flex-col p-2", isMobile ? "border-t" : "border-l")}>
              <ColumnHeader label={t("switcher.workspacesColumn")} />
              {orgSpaces.isError ? (
                <p className="text-destructive px-2 py-4 text-xs">{t("error.generic")}</p>
              ) : shownSpaces.length === 0 && !offersOverview ? (
                <p className="text-muted-foreground px-2 py-4 text-xs">
                  {t("switcher.workspacesEmpty")}
                </p>
              ) : (
                <div className={cn("flex flex-col gap-1", !isMobile && LIST_BOX)}>
                  {/* Not a space: a mode over the working space, set apart above them. */}
                  {offersOverview && (
                    <div className="border-b pb-1">
                      <PickerRow
                        aria-current={overviewCurrent || undefined}
                        onClick={chooseOverview}
                        rowClassName={overviewCurrent && "bg-primary/10 hover:bg-primary/10"}
                        onNavigate={closeSwitcherAndSidebar}
                      >
                        <OverviewTile className="size-6 rounded-md" />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">
                          {overviewLabel}
                        </span>
                      </PickerRow>
                    </div>
                  )}
                  {orgSpaces.isPending && <SpaceRowsSkeleton />}
                  {shownSpaces.map((space) => {
                    const isCurrent = space.id === currentSpaceId && !overview.on;
                    const enterable = isSpaceEnterable(space);
                    return (
                      // Narrows to this workspace and closes the panel. A closed space is listed
                      // but cannot be entered (and an orphaned personal one only managed):
                      // disabled, and says why.
                      <PickerRow
                        key={space.id}
                        data-testid={`space-item-${space.id}`}
                        aria-current={isCurrent || undefined}
                        disabled={!enterable}
                        title={
                          enterable ? undefined : t("spaces.requestAccess", { ns: "settings" })
                        }
                        onClick={() => chooseSpace(space.id)}
                        rowClassName={isCurrent && "bg-primary/10 hover:bg-primary/10"}
                        settings={
                          enterable
                            ? {
                                to: "/workspace-settings",
                                label: t("switcher.settingsOf", { name: spaceLabel(space, t) }),
                                pinned: isCurrent || isMobile,
                                onPick: settingsPick("/workspace-settings", {
                                  orgId: currentOrg.id,
                                  spaceId: space.id,
                                }),
                              }
                            : undefined
                        }
                        onNavigate={closeSwitcherAndSidebar}
                      >
                        <SpaceName
                          space={space}
                          size="md"
                          className="max-w-[65%] shrink-0 font-medium"
                        >
                          {space.isDefault && (
                            <Star
                              size={12}
                              role="img"
                              aria-label={t("switcher.defaultSpace")}
                              className="shrink-0 fill-amber-500 text-amber-500"
                            >
                              <title>{t("switcher.defaultSpace")}</title>
                            </Star>
                          )}
                        </SpaceName>
                        <RowRole>
                          {enterable
                            ? space.role && spaceRoleLabel(space.role, t)
                            : t("switcher.spaceOnRequest")}
                        </RowRole>
                      </PickerRow>
                    );
                  })}
                </div>
              )}
              {accessSpace && (
                <FooterRow
                  to={MY_ACCESS_PATH}
                  icon={IdCard}
                  label={t("switcher.myAccess")}
                  onNavigate={closeSwitcherAndSidebar}
                  onPick={settingsPick(MY_ACCESS_PATH, {
                    orgId: currentOrg.id,
                    spaceId: accessSpace.id,
                  })}
                />
              )}
              {/* Adding a workspace happens in the current organization's settings. Creating is
                  `spaces:write`, an organization-level permission the org listing carries. */}
              {maySpaceWrite && (
                <FooterRow
                  divider={!accessSpace}
                  to={NEW_SPACE_ADDRESS}
                  label={t("spaces.create", { ns: "settings" })}
                  onNavigate={closeSwitcherAndSidebar}
                />
              )}
            </div>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The surface an `OrgSpaceTile` sits on: the badge is ringed in it and laid on it, so a
 * `transparent` space tile shows that surface, never the organization's tile under the corner.
 * Every string is spelled out whole so Tailwind sees it.
 */
const BADGE_SURFACE_CLASSES = {
  sidebar: "bg-sidebar ring-sidebar",
  canvas: "bg-canvas ring-canvas",
} as const;

/**
 * The organization's tile with the space's as a badge on its corner, on `surface` (the
 * background it sits on). The switcher's trigger and the shell's sidebar opener draw it alike.
 * « Tous les espaces » is no space: no badge, the name beside it says it.
 */
export function OrgSpaceTile({
  surface,
  className,
}: {
  surface: keyof typeof BADGE_SURFACE_CLASSES;
  className?: string;
}) {
  const { currentOrg, loading } = useOrg();
  const { currentSpace } = useContextNames();
  const viewer = useViewer();
  if (loading) return <Skeleton className={cn("size-8 shrink-0 rounded-lg", className)} />;
  if (!currentOrg) return null;
  return (
    // `flex`, never inline: under a span parent an inline root wraps the org tile (a block), and
    // WebKit then resolves the badge's `-right-1` against a split, zero-width box — the badge
    // lands on the left corner.
    <span className={cn("relative flex shrink-0", className)} aria-hidden="true">
      <IdentityTile {...orgTile(currentOrg)} className="size-8 rounded-lg" />
      {currentSpace && (
        <span
          className={cn(
            "absolute -right-1 -bottom-1 size-4 rounded-[5px] ring-2",
            BADGE_SURFACE_CLASSES[surface],
          )}
        >
          <IdentityTile {...spaceTile(currentSpace, viewer)} className="size-full rounded-[5px]" />
        </span>
      )}
    </span>
  );
}
