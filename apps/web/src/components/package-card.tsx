// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { Card } from "@appstrate/ui/components/card";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { cn } from "@appstrate/ui/cn";
import { SkeletonLine } from "./skeleton-line";
import { CountBadge } from "./count-badge";
import { PackageIcon } from "./package-icon";
import { RunAgentButton } from "./run-agent-button";
import type { CardItem } from "../lib/package-card-item";
import { useSpaceLink } from "../hooks/use-current-space";
import { PackageSpaces } from "./package-spaces";
import {
  IntegrationLogoStack,
  IntegrationLogoStackSkeleton,
} from "@appstrate/ui/components/integration-logo-stack";
import { usePackagePagePath } from "../hooks/use-sheet-opens";

/**
 * A package as a card, the same on every surface (the dashboard, the index pages, the
 * catalogue), and the same height on every one of them, whatever it carries: three rows of a
 * fixed height, none of them optional. The tile, left of the name (one line) and the description
 * (two lines, both reserved however short it is); then the footer: what the package works with
 * as stacked tiles alone, the names in their tooltips (an agent's integrations, a list spanning
 * spaces its spaces), or a line of text (`meta`), and at its end what acts (run, `actions`). What
 * a package is beyond that (its version, keywords, origin) is its page's, not the card's. A run in
 * progress and unread runs mark the tile, never a row. The card is ONE link, its title's,
 * stretched over the surface (`after:absolute after:inset-0`); the footer is raised above it.
 */
export function PackageCard({
  id,
  spaceIds,
  homeSpaceId,
  displayName,
  description,
  type,
  source,
  runningRuns,
  usedByAgents,
  unreadCount,
  actions,
  icon,
  identity,
  logo,
  integrations,
  inactiveIntegrations,
  meta,
  showSpace = false,
  showRun = true,
  href,
  onOpen,
  headingLevel = 2,
}: CardItem & {
  /** Stack the item's spaces in the footer: a list spanning spaces (like `FileTile`'s). */
  showSpace?: boolean;
  /**
   * Whether an agent card offers to run it. False in the catalogue: a package this space has not
   * activated cannot be run from here.
   */
  showRun?: boolean;
  /** Where the card leads instead of its Studio page (the catalogue: the package's sheet). */
  href?: string;
  /** What the card does when it has no `href`, instead of navigating. */
  onOpen?: () => void;
  /** 3 where the cards sit under a section's `<h2>` (the dashboard). */
  headingLevel?: 2 | 3;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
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
  const running = type === "agent" && (runningRuns ?? 0) > 0;
  const stacksIntegrations = type === "agent" && !!integrations?.length;
  // A skill's or a tool's own line when its page gives none: what it is used by.
  const line =
    meta ??
    (type !== "agent" && (usedByAgents ?? 0) > 0 ? (
      <span className="truncate">{t("list.usedByAgents", { count: usedByAgents })}</span>
    ) : null);
  const acts =
    actions ??
    (type === "agent" && showRun && (
      // Listed here IS runnable here: the index and the launch routes read the same rule (placed in
      // this space and switched on), so the card never has to explain an activation it could not carry.
      <RunAgentButton
        packageId={id}
        spaceIds={spaceIds}
        displayName={displayName}
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground hover:text-primary"
      />
    ));

  return (
    // `--tile-ring`: the card's ground at rest and hovered, which its stacked tiles (spaces,
    // integration logos) and the marks on its tile ring themselves in.
    // A card that leads nowhere does not react to the pointer.
    <Card
      className={cn(
        "relative flex h-full w-full flex-col gap-3 p-4 transition-colors [--tile-ring:var(--color-card)]",
        opens &&
          "hover:border-foreground/20 hover:bg-muted/50 hover:[--tile-ring:color-mix(in_oklab,var(--color-muted)_50%,var(--color-card))]",
      )}
    >
      <div className="flex min-w-0 gap-3">
        <span className="relative h-fit shrink-0">
          {icon ?? (
            <PackageIcon
              type={type}
              id={id}
              name={displayName}
              icon={type === "agent" ? identity?.icon : logo}
              color={identity?.color}
            />
          )}
          <CountBadge
            count={unreadCount ?? 0}
            label={t("dashboard.unreadRuns", { ns: "agents", count: unreadCount ?? 0 })}
            className="absolute -top-1.5 -right-1.5 ring-2 ring-(--tile-ring)"
          />
          {running && (
            <span
              role="img"
              aria-label={t("status.running", { ns: "common" })}
              title={t("status.running", { ns: "common" })}
              className="bg-primary absolute -right-1 -bottom-1 size-2.5 animate-pulse rounded-full ring-2 ring-(--tile-ring)"
            />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex h-5 min-w-0 items-center gap-1.5">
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
            {source === "system" && (
              <ShieldCheck
                className="text-muted-foreground relative z-10 size-3.5 shrink-0"
                role="img"
                aria-label={t("list.badgeBuiltIn")}
              />
            )}
          </div>
          {/* Two lines held even when it is shorter: the card's height never follows its text. */}
          <p className="text-muted-foreground mt-0.5 line-clamp-2 h-8 text-xs leading-4">
            {description || ""}
          </p>
        </div>
      </div>
      <div
        data-testid="package-card-footer"
        className="text-muted-foreground relative z-10 mt-auto flex h-7 min-w-0 items-center gap-2 text-xs"
      >
        {stacksIntegrations && (
          <IntegrationLogoStack
            integrations={integrations}
            inactive={inactiveIntegrations}
            tilesOnly
          />
        )}
        {stacksIntegrations && showSpace && (
          <span aria-hidden className="bg-border h-3 w-px shrink-0" />
        )}
        {showSpace && <PackageSpaces item={{ homeSpaceId, spaceIds, source }} tilesOnly />}
        {line && <span className="flex min-w-0 flex-1 items-center gap-1">{line}</span>}
        {acts && <div className="ml-auto flex shrink-0 items-center">{acts}</div>}
      </div>
    </Card>
  );
}

/**
 * `PackageCard` while its collection loads, in the card's own fixed rows: the tile, the name and
 * two lines of description, then the footer with what the list's cards carry there.
 */
export function PackageCardSkeleton({
  runnable = false,
  integrations = false,
  spaceName = false,
  meta = false,
  action = false,
}: {
  /** The run button at the footer's end. */
  runnable?: boolean;
  /** The stack of an agent's integrations. */
  integrations?: boolean;
  /** The stack of the item's spaces (a list spanning spaces). */
  spaceName?: boolean;
  /** A line of text in the footer (an integration's origin, the catalogue's). */
  meta?: boolean;
  /** A button at the footer's end (the catalogue's « Gérer l'accès… »). */
  action?: boolean;
}) {
  return (
    <Card className="flex h-full w-full flex-col gap-3 p-4">
      <div className="flex min-w-0 gap-3">
        <Skeleton className="size-10 shrink-0 rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <div className="flex h-5 items-center">
            <SkeletonLine className="w-28 text-sm font-medium" />
          </div>
          <div className="mt-0.5 h-8">
            <SkeletonLine className="w-full text-xs leading-4" />
            <SkeletonLine className="w-2/3 text-xs leading-4" />
          </div>
        </div>
      </div>
      <div className="mt-auto flex h-7 items-center gap-2 text-xs">
        {integrations && <IntegrationLogoStackSkeleton />}
        {spaceName && <SkeletonLine className="w-10" />}
        {meta && <SkeletonLine className="w-36" />}
        {runnable && <Skeleton className="ml-auto size-7 rounded-md" />}
        {action && <Skeleton className="ml-auto h-7 w-28 rounded-md" />}
      </div>
    </Card>
  );
}
