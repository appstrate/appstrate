// SPDX-License-Identifier: Apache-2.0

/**
 * The building block the Account and Organization shells share: a rail beside the page from `md`
 * up, about who the shell is about (its top row: « Retour », the tile, the name), and the page's
 * column under the shared `ShellHeader`. Each shell fills the rail with its own groups; this file
 * holds no group. Below `md` the rail is not drawn: the header's leading control is the way back
 * (to a scope's list of sections, or out of the shell), and a scope's index shows the list of
 * sections as its page (`pages/settings/layout.tsx`).
 *
 * The rail is as wide as the Work sidebar and resizable with it, from `md` up (`ShellBarResizeHandle`):
 * one width for every shell, set here as the Work shell sets it.
 *
 * Eager, unlike the shells themselves: their skeletons are drawn with it, so a shell's first paint
 * is its own structure.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { IdentityTile } from "@appstrate/ui/components/identity-tile";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { IdentityTileProps } from "../lib/identity-tile-props";
import { PAGE_COLUMN } from "../lib/page-column";
import { AppVersion } from "./app-version";
import { useSidebarWidthStore, sidebarWidthStyle } from "../stores/sidebar-store";
import { RAIL_CLASS, RAIL_TOP_ROW_CLASS } from "./settings/rail-shell";
import { ShellBarResizeHandle } from "./shell-bar-resize-handle";
import { ShellFrameProvider } from "./shell-header-slots";
import { ShellHeader } from "./shell-header";
import { ViewAsBanner } from "./view-as-banner";

/** Who the rail is about (the organization, the account): its tile and name. */
export interface RailIdentity {
  tile: IdentityTileProps;
  name: string;
  /** A person's tile is round, as the account menu draws it. */
  round?: boolean;
}

/** The rail's top row: « Retour » as a chevron, then the tile and the name of who the rail is about. */
function RailHeader({
  returnTo,
  identity,
}: {
  returnTo: string | null;
  /** `null` while the shell's code loads: blocks where they will stand. */
  identity: RailIdentity | null;
}) {
  const { t } = useTranslation("common");
  return (
    <div className={RAIL_TOP_ROW_CLASS}>
      {returnTo === null || identity === null ? (
        <>
          <Skeleton className="desktop-pointer:size-8 size-11 shrink-0 rounded-md" />
          <Skeleton className="size-6 shrink-0 rounded-md" />
          <Skeleton className="h-4 w-28" />
        </>
      ) : (
        <>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            render={<Link to={returnTo} />}
            aria-label={t("btn.back")}
            title={t("btn.back")}
          >
            <ChevronLeft />
          </Button>
          <IdentityTile
            {...identity.tile}
            shape={identity.round ? "round" : undefined}
            className={cn("size-6 shrink-0", !identity.round && "rounded-md")}
          />
          <span className="min-w-0 truncate text-sm font-semibold">{identity.name}</span>
        </>
      )}
    </div>
  );
}

/** The rail's frame, which its resize handle controls. */
const RAIL_ID = "shell-rail";

/** Where the header's way back leads below `md`, and what it says. */
export interface RailBack {
  to: string;
  label: string;
}

/** The header's way back below `md`, where the rail is not drawn: a chevron, named by `label`. */
function PhoneBack({ to, label }: RailBack) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="-ml-2 size-11 shrink-0 md:hidden"
      render={<Link to={to} />}
      aria-label={label}
      title={label}
      data-testid="shell-back"
    >
      <ChevronLeft className="size-5" />
    </Button>
  );
}

export function RailLayout({
  identity,
  returnTo,
  rail,
  back,
  children,
}: {
  identity: RailIdentity | null;
  /** « Retour »: the last Work address the reader left. `null` while the shell's code loads. */
  returnTo: string | null;
  /** The rail's groups, in order. */
  rail: ReactNode;
  /** The header's way back below `md`; `null` while the shell's code loads. */
  back: RailBack | null;
  /** The page column's content. */
  children: ReactNode;
}) {
  const railWidth = useSidebarWidthStore((state) => state.width);
  return (
    <ShellFrameProvider>
      <div className="bg-canvas flex h-svh w-full" style={sidebarWidthStyle(railWidth)}>
        <aside id={RAIL_ID} className={RAIL_CLASS}>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <RailHeader returnTo={returnTo} identity={identity} />
            {rail}
            <div className="px-4 py-3">
              <AppVersion />
            </div>
          </div>
          {/* After the scroll column so the separator is not the rail's first tab stop. */}
          <ShellBarResizeHandle controls={RAIL_ID} />
        </aside>
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <ShellHeader leading={back && <PhoneBack {...back} />} />
          {/* Where the Work shell draws it: atop the page, on every route. It names an
              organization only in the Organization shell; the Account shell's address names none,
              so it draws nothing there. */}
          <ViewAsBanner />
          <main className={cn("min-w-0 flex-1", PAGE_COLUMN)}>{children}</main>
        </div>
      </div>
    </ShellFrameProvider>
  );
}
