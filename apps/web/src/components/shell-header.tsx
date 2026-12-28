// SPDX-License-Identifier: Apache-2.0

/**
 * The one header of the four shells. Row one: the shell's leading control, the trail, the page's
 * controls, the bell, the shell's trailing entry; a page's title block and tabs fill rows two and
 * three (`shell-header-slots.tsx`). Only `leading` and `trailing` differ per shell.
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

  // `group/header` lets the cells ask whether a page filled the lead slot. The band's rule is an
  // inset shadow, not a border: a border would add a pixel to rows that are exactly
  // `--spacing-header`, the height the rails' top rows share.
  return (
    <header
      className={cn(
        "bg-canvas group/header sticky top-0 z-20 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] shadow-[inset_0_-1px_0_0_var(--color-border)]",
        hidden && "invisible",
      )}
    >
      {/* With a title block the controls move to row two, so the trail runs over their column too. */}
      <div
        className={cn(
          "h-header pl-gutter col-start-1 row-start-1 flex min-w-0 items-center gap-2 group-has-[[data-header-lead]:not(:empty)]/header:col-span-2",
          rowClassName,
        )}
      >
        {leading}
        <div className="flex min-w-0 flex-1 items-center">
          <ShellBreadcrumb />
        </div>
      </div>
      <HeaderSlotOutlet
        slot="lead"
        data-header-lead
        className="px-gutter col-start-1 row-start-2 flex min-w-0 items-center py-2 empty:hidden max-md:col-span-3"
      />
      {/* The page's actions: row one, left of the bell; with a title block, from `md` up at row
          two's end, level with the title, below `md` on row three under the identity. */}
      <HeaderSlotOutlet
        slot="actions"
        data-header-actions
        className="md:group-has-[[data-header-lead]:not(:empty)]/header:pr-gutter max-md:group-has-[[data-header-lead]:not(:empty)]/header:px-gutter col-start-2 row-start-1 flex items-center gap-1 pl-2 empty:hidden has-[>[data-bar-actions]:empty]:hidden max-md:group-has-[[data-header-lead]:not(:empty)]/header:col-span-3 max-md:group-has-[[data-header-lead]:not(:empty)]/header:col-start-1 max-md:group-has-[[data-header-lead]:not(:empty)]/header:row-start-3 max-md:group-has-[[data-header-lead]:not(:empty)]/header:flex-wrap max-md:group-has-[[data-header-lead]:not(:empty)]/header:justify-self-start max-md:group-has-[[data-header-lead]:not(:empty)]/header:pb-2 md:group-has-[[data-header-lead]:not(:empty)]/header:col-span-2 md:group-has-[[data-header-lead]:not(:empty)]/header:row-start-2 md:group-has-[[data-header-lead]:not(:empty)]/header:justify-self-end"
      />
      {/* Where a drawer holds the bell below `md`, this cell is only the right gutter there. */}
      <div className="pr-gutter h-header col-start-3 row-start-1 flex shrink-0 items-center gap-1 md:pl-2">
        {orgId && <NotificationBell className={bellInDrawer ? "max-md:hidden" : undefined} />}
        {trailing}
      </div>
      <HeaderSlotOutlet slot="tabs" className="px-gutter col-span-3 empty:hidden" />
    </header>
  );
}
