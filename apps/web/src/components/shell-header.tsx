// SPDX-License-Identifier: Apache-2.0

/**
 * The one header of the four shells. Row one, `h-header` like the rails' top rows: the shell's
 * leading control, the trail, the page's controls, the bell, the shell's trailing entry. A page's
 * tabs, or its heading, add a row under it (`shell-header-slots.tsx`). Only `leading` and
 * `trailing` differ per shell.
 */
import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { HeaderSlotOutlet } from "@/components/shell-header-slots";
import { NotificationBell } from "@/components/notification-bell";
import { ShellBreadcrumb } from "@/components/shell-breadcrumb";
import { useCurrentOrgId } from "@/hooks/use-scope";

export function ShellHeader({
  leading,
  trailing,
  bellInDrawer = false,
  hidden = false,
  rowClassName,
}: {
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Below `md` a drawer holds the bell (Work's sidebar): the header shows it from `md` up only. */
  bellInDrawer?: boolean;
  hidden?: boolean;
  /** Row one's own inset (Work's collapsed sidebar). */
  rowClassName?: string | false;
}) {
  const orgId = useCurrentOrgId();

  // `@container/bar` lets the trail and the deeds fold with the header, which a docked panel narrows.
  // The band's rule is an inset shadow, not a border: a border would add a pixel to rows that are
  // exactly `--spacing-header`, the height the rails' top rows share.
  return (
    <header
      className={cn(
        "bg-canvas @container/bar sticky top-0 z-20 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] shadow-[inset_0_-1px_0_0_var(--color-border)]",
        hidden && "invisible",
      )}
    >
      <div
        className={cn(
          "h-header pl-gutter col-start-1 row-start-1 flex min-w-0 items-center gap-2",
          rowClassName,
        )}
      >
        {leading}
        <div className="flex min-w-0 flex-1 items-center">
          <ShellBreadcrumb />
        </div>
      </div>
      <HeaderSlotOutlet
        slot="actions"
        data-header-actions
        className="col-start-2 row-start-1 flex items-center gap-1 pl-2 empty:hidden has-[>[data-bar-actions]:empty]:hidden"
      />
      {/* Where a drawer holds the bell below `md`, this cell is only the right gutter there. */}
      <div className="pr-gutter h-header col-start-3 row-start-1 flex shrink-0 items-center gap-1 md:pl-2">
        {orgId && <NotificationBell className={bellInDrawer ? "max-md:hidden" : undefined} />}
        {trailing}
      </div>
      <HeaderSlotOutlet
        slot="lead"
        data-header-lead
        className="px-gutter col-span-3 flex min-w-0 items-center py-2 empty:hidden"
      />
      <HeaderSlotOutlet slot="tabs" className="px-gutter col-span-3 empty:hidden" />
    </header>
  );
}
