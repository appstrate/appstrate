// SPDX-License-Identifier: Apache-2.0

/**
 * The one header of the four shells (Instance, Account, Organization, Work): a sticky band whose
 * first row is the same on every page — the shell's leading control, the trail, the page's
 * controls, then the bell where the address names an organization and the shell's own entry
 * after it. A page with a title block adds its identity in row two and its tabs in row three
 * (`shell-header-slots.tsx`). What differs from one shell to the next is passed in: the leading
 * control (Work's sidebar opener, a rail shell's way back on a phone, the Instance's brand) and
 * the trailing entry (the Instance's user menu); never the band itself.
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
  /** Ahead of the trail, in row one: the shell's own way to its navigation. */
  leading?: ReactNode;
  /** After the bell, at row one's end: the shell's own entry (the Instance's user menu). */
  trailing?: ReactNode;
  /** Below `md` a drawer holds the bell (Work's sidebar): the header shows it from `md` up only. */
  bellInDrawer?: boolean;
  /** Drawn but not shown (Work's phone drawer covers it). */
  hidden?: boolean;
  /** Row one's own inset (Work's collapsed sidebar). */
  rowClassName?: string | false;
}) {
  // Notifications belong to an organization: the bell stands where the address names one.
  const orgId = useCurrentOrgId();

  // One band, up to four rows, on a three-column grid. Row one is the same on
  // every page: the leading control, the trail, the page's controls and the
  // bell. A page with a title block (a detail page, a settings page) adds its
  // identity in row two and takes its controls down with it: from `md` up at
  // row two's right end, level with the title; below `md` on a row of their own
  // under it, so the identity keeps the full width. Its tabs come last. `group/header` lets the cells ask whether a page has
  // filled the lead slot (`has-[[data-header-lead]:not(:empty)]`). The band's
  // rule is an inset shadow, not a border: a border would add a pixel to rows
  // that are exactly `--spacing-header`, the height the rails' top rows share.
  return (
    <header
      className={cn(
        "bg-canvas group/header sticky top-0 z-20 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] shadow-[inset_0_-1px_0_0_var(--color-border)]",
        hidden && "invisible",
      )}
    >
      {/* Edge to edge, never centred on the page width: the header belongs to
          the shell, not to the page column. With a title block, the trail runs
          over the controls' column too: they are in row two, and must not
          squeeze it. */}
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
      {/* The page's title block, under the trail. */}
      <HeaderSlotOutlet
        slot="lead"
        data-header-lead
        className="px-gutter col-start-1 row-start-2 flex min-w-0 items-center py-2 empty:hidden max-md:col-span-3"
      />
      {/* The page's own actions: in row one, left of the bell. For a page with a
          title block, from `md` up at row two's right end, level with the title;
          below `md` on row three, under the identity, from its start. */}
      <HeaderSlotOutlet
        slot="actions"
        data-header-actions
        className="md:group-has-[[data-header-lead]:not(:empty)]/header:pr-gutter max-md:group-has-[[data-header-lead]:not(:empty)]/header:px-gutter col-start-2 row-start-1 flex items-center gap-1 pl-2 empty:hidden max-md:group-has-[[data-header-lead]:not(:empty)]/header:col-span-3 max-md:group-has-[[data-header-lead]:not(:empty)]/header:col-start-1 max-md:group-has-[[data-header-lead]:not(:empty)]/header:row-start-3 max-md:group-has-[[data-header-lead]:not(:empty)]/header:flex-wrap max-md:group-has-[[data-header-lead]:not(:empty)]/header:justify-self-start max-md:group-has-[[data-header-lead]:not(:empty)]/header:pb-2 md:group-has-[[data-header-lead]:not(:empty)]/header:col-span-2 md:group-has-[[data-header-lead]:not(:empty)]/header:row-start-2 md:group-has-[[data-header-lead]:not(:empty)]/header:justify-self-end"
      />
      {/* The one utility that is global but not personal: notifications. Same
          place on every page that names an organization. Where a drawer holds it
          below `md`, this cell is only the right gutter there. */}
      <div className="pr-gutter h-header col-start-3 row-start-1 flex shrink-0 items-center gap-1 md:pl-2">
        {orgId && <NotificationBell className={bellInDrawer ? "max-md:hidden" : undefined} />}
        {trailing}
      </div>
      {/* The page's tabs: the same band, closed by the header's own rule. */}
      <HeaderSlotOutlet slot="tabs" className="px-gutter col-span-3 empty:hidden" />
    </header>
  );
}
