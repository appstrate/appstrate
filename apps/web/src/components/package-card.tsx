// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { Badge as UIBadge } from "@appstrate/ui/components/badge";
import { Card } from "@appstrate/ui/components/card";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { cn } from "@appstrate/ui/cn";
import { SkeletonBadge, SkeletonLine } from "./skeleton-line";
import { RunStatusBadge, MetaBadge } from "./status-badge";
import { CountBadge } from "./count-badge";
import { PackageIcon } from "./package-icon";
import { RunAgentButton } from "./run-agent-button";
import type { CardItem } from "../lib/package-card-item";
import { useSharedFromText } from "../hooks/use-shared-from-text";
import { PackageSharedFrom } from "./package-shared-from";
import { useSpaceLink } from "../hooks/use-current-space";
import { PackageSpaces } from "./package-spaces";
import {
  IntegrationLogoStack,
  IntegrationLogoStackSkeleton,
} from "@appstrate/ui/components/integration-logo-stack";
import { usePackagePagePath } from "../hooks/use-sheet-opens";

/**
 * A package as a card, the same on every surface (the dashboard, the index
 * pages, the catalogue): its tile, name and description, its badges top right,
 * its keywords and an optional footer row. The card is ONE link, its title's,
 * stretched over the surface (`after:absolute after:inset-0`); what acts on
 * its own (run, the footer) is raised above it. A deed wider than an icon (the
 * catalogue's « Ajouter à … ») goes in the footer row, never beside the title:
 * there it would take the width the name and the description need.
 */
const KEYWORD_PILL = "bg-background text-muted-foreground shrink-0 px-2 text-[0.7rem] font-normal";

export function PackageCard({
  id,
  spaceIds,
  homeSpaceId,
  displayName,
  description,
  type,
  source,
  version,
  runningRuns,
  keywords,
  usedByAgents,
  unreadCount,
  actions,
  autoInstalled,
  icon,
  identity,
  logo,
  integrations,
  inactiveIntegrations,
  meta,
  showSpace = false,
  showRun = true,
  runAsksSpace = false,
  href,
  onOpen,
  headingLevel = 2,
}: CardItem & {
  /** Name the item's spaces on the card: a list spanning spaces (like `FileTile`'s). */
  showSpace?: boolean;
  /**
   * Whether an agent card offers to run it. False in the catalogue: a package
   * this space has not activated cannot be run from here, and the button would
   * make those cards a row taller than the rest.
   */
  showRun?: boolean;
  /** The run names its own space (`RunAgentButton`'s `asksSpace`): the dashboard's cards. */
  runAsksSpace?: boolean;
  /** Where the card leads instead of its Studio page (the catalogue: the package's sheet). */
  href?: string;
  /** What the card does when it has no `href`, instead of navigating. */
  onOpen?: () => void;
  /** 3 where the cards sit under a section's `<h2>` (the dashboard). */
  headingLevel?: 2 | 3;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  const sharedFrom = useSharedFromText(homeSpaceId, source === "system");
  const linkInSpace = useSpaceLink();
  const packagePage = usePackagePagePath();
  const page = packagePage(type, id);
  const to = href ?? (page ? linkInSpace(page, spaceIds) : undefined);
  const opens = Boolean(to || onOpen);
  // The focus ring is drawn on the stretched overlay, i.e. around the whole
  // card: on the title itself `truncate` would clip it.
  const titleClass =
    "truncate outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring";
  const Heading = headingLevel === 3 ? "h3" : "h2";

  return (
    // `--tile-ring`: the card's ground at rest and hovered, which its stacked tiles (spaces,
    // integration logos) ring themselves in.
    // A card that leads nowhere does not react to the pointer.
    <Card
      className={cn(
        "relative flex h-full w-full flex-col p-4 transition-colors [--tile-ring:var(--color-card)]",
        opens &&
          "hover:border-foreground/20 hover:bg-muted/50 hover:[--tile-ring:color-mix(in_oklab,var(--color-muted)_50%,var(--color-card))]",
      )}
    >
      {/* The icon tile sits LEFT of the title and its description, the way a
          store's card reads: what it is, then what it does. */}
      <div className="flex min-w-0 gap-3">
        {icon ?? (
          <PackageIcon
            type={type}
            id={id}
            name={displayName}
            icon={type === "agent" ? identity?.icon : logo}
            color={identity?.color}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Heading className="text-foreground truncate text-sm font-medium">
                {onOpen && !href ? (
                  <button type="button" className={titleClass} onClick={onOpen}>
                    {displayName}
                  </button>
                ) : to ? (
                  <Link to={to} className={titleClass}>
                    {displayName}
                  </Link>
                ) : (
                  // A page that does not open for the reader: the title alone, no link.
                  <span className="truncate">{displayName}</span>
                )}
              </Heading>
            </div>
            <div className="relative z-10 flex shrink-0 items-center gap-1.5">
              {source === "system" && (
                <span title={t("list.badgeBuiltIn")}>
                  <ShieldCheck
                    className="text-muted-foreground size-4"
                    role="img"
                    aria-label={t("list.badgeBuiltIn")}
                  />
                </span>
              )}
              {autoInstalled && <MetaBadge label={t("list.badgeAutoInstalled")} />}
              <CountBadge
                count={unreadCount ?? 0}
                label={t("dashboard.unreadRuns", { ns: "agents", count: unreadCount ?? 0 })}
              />
              {type === "agent" && !!runningRuns && runningRuns > 0 && (
                <RunStatusBadge status="running" />
              )}
              {/* Listed here IS runnable here: the index and the launch routes
                  read the same rule (placed in this space and switched on), so
                  the card never has to explain an activation the row could not
                  carry. A package placed here but switched off is not on this
                  list at all — it is in the space library, with its switch. */}
              {type === "agent" && showRun && (
                <RunAgentButton
                  packageId={id}
                  spaceIds={spaceIds}
                  asksSpace={runAsksSpace}
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-primary desktop-pointer:size-7"
                />
              )}
            </div>
          </div>
          {/* Up to two lines, no reserved second one: the grid stretches every
          card of a row to the tallest and the footer sits at the bottom
          (`mt-auto`), so rows stay aligned without an empty line under a
          short description. */}
          <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs">{description || ""}</p>
          {/* Under the description and still right of the icon: the text column
              never runs under the tile. */}
          {(version || integrations?.length || showSpace || sharedFrom || meta) && (
            <div className="text-muted-foreground/80 mt-2 flex min-w-0 items-center gap-2 text-xs">
              {version && (
                <UIBadge variant="secondary" className="shrink-0 font-mono text-[10px]">
                  v{version}
                </UIBadge>
              )}
              {integrations && (
                <IntegrationLogoStack integrations={integrations} inactive={inactiveIntegrations} />
              )}
              {showSpace && <PackageSpaces item={{ homeSpaceId, spaceIds, source }} />}
              <PackageSharedFrom homeSpaceId={homeSpaceId} system={source === "system"} inline />
              {(showSpace || sharedFrom) && meta && <span aria-hidden>·</span>}
              {meta}
            </div>
          )}
        </div>
      </div>
      {keywords?.length || (type !== "agent" && (usedByAgents ?? 0) > 0) ? (
        <div className="no-scrollbar scroll-fade-x relative z-10 mt-2 flex w-full gap-1 overflow-x-auto">
          {keywords?.map((kw) => (
            <UIBadge key={kw} variant="outline" className={KEYWORD_PILL}>
              {kw}
            </UIBadge>
          ))}
          {type !== "agent" && usedByAgents !== undefined && usedByAgents > 0 && (
            <UIBadge variant="outline" className={KEYWORD_PILL}>
              {t("list.usedByAgents", { count: usedByAgents, ns: "agents" })}
            </UIBadge>
          )}
        </div>
      ) : null}
      {actions && <div className="min-h-3" aria-hidden />}
      {actions && (
        <div
          // `min-h-8` so a footer carrying a button and one carrying a line of
          // text are the same height, which is what kept the rows ragged.
          className="border-border relative z-10 mt-auto flex min-h-8 items-center justify-between gap-2 border-t pt-3"
        >
          {actions}
        </div>
      )}
    </Card>
  );
}

/**
 * `PackageCard` while its collection loads, at its fullest: two lines of
 * description, a version, keywords — and, when `runnable`, the run button that
 * makes the title row `size-7` tall; with `action`, the footer row and its button.
 */
export function PackageCardSkeleton({
  runnable = false,
  meta = "version",
  spaceName = false,
  keywords = true,
  integrations = false,
  action = false,
}: {
  runnable?: boolean;
  /** The footer row's button, at the card's end (the catalogue's « Gérer l'accès… »). */
  action?: boolean;
  /** The stack of an agent's integration logos beside the version. */
  integrations?: boolean;
  /** The card names its space beside the version (a list spanning spaces). */
  spaceName?: boolean;
  /** What the line under the description carries: a version badge, a line of text (the catalogue's origin), or both. */
  meta?: "version" | "line" | "both";
  /** The keyword pills under the card's body. */
  keywords?: boolean;
}) {
  return (
    <Card className="flex h-full w-full flex-col p-4">
      <div className="flex min-w-0 gap-3">
        <Skeleton className="size-10 shrink-0 rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <div className={cn("flex items-center", runnable && "min-h-7")}>
            <SkeletonLine className="w-28 text-sm font-medium" />
          </div>
          <SkeletonLine className="mt-0.5 w-full text-xs" />
          <SkeletonLine className="w-2/3 text-xs" />
          <div className="mt-2 flex min-w-0 items-center gap-2 text-xs">
            {meta !== "line" && <SkeletonBadge className="w-14 font-mono text-[10px]" />}
            {integrations && <IntegrationLogoStackSkeleton />}
            {meta !== "version" && <SkeletonLine className="w-36" />}
            {spaceName && <SkeletonLine className="w-20" />}
          </div>
        </div>
      </div>
      {keywords && (
        <div className="mt-2 flex gap-1">
          {["w-12", "w-16", "w-24"].map((width) => (
            <SkeletonBadge key={width} className={cn(KEYWORD_PILL, width)} />
          ))}
        </div>
      )}
      {action && (
        <>
          <div className="min-h-3" aria-hidden />
          <div className="border-border mt-auto flex min-h-8 items-center justify-end border-t pt-3">
            <Skeleton className="h-7 w-28 rounded-md" />
          </div>
        </>
      )}
    </Card>
  );
}
