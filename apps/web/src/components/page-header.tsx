// SPDX-License-Identifier: Apache-2.0

import type { ReactNode, Ref } from "react";
import { cn } from "@appstrate/ui/cn";
import type { BreadcrumbEntry } from "@/stores/breadcrumb-store";
import { useBreadcrumb } from "@/stores/breadcrumb-store";
import { SkeletonLine } from "./skeleton-line";

type PageTitleVariant = "default" | "collection";

/** A page title's type (an `<h1>`, a settings page's `<h2>`); `collection` is a level-one page's. */
export const PAGE_TITLE_CLASS = "text-lg font-semibold";
const COLLECTION_TITLE_CLASS = "text-lg font-semibold md:text-2xl";
const TITLE_CLASS: Record<PageTitleVariant, string> = {
  default: PAGE_TITLE_CLASS,
  collection: COLLECTION_TITLE_CLASS,
};

interface PageHeadingProps {
  /** `undefined` while the page still reads what it is: a skeleton holds the title's place. */
  title: ReactNode;
  variant?: PageTitleVariant;
  /** Custom leading icon node. */
  icon?: ReactNode;
  /** Beside the title, on its line: status pills. */
  aside?: ReactNode;
  /** One line under the title, styled like a settings heading's. */
  description?: ReactNode;
  actions?: ReactNode;
  /** The actions' box as a portal target, drawn even while empty (`SettingsPageActions`). */
  actionsRef?: Ref<HTMLDivElement>;
  /** Lets an action group move below the title when the container is genuinely too narrow. */
  wrapActions?: boolean;
  children?: ReactNode;
}

/**
 * The page's title block in its content, with no trail of its own: `PageHeader` for a page, or a
 * layout whose trail another component publishes (`SettingsPane`).
 */
export function PageHeading({
  title,
  variant = "default",
  icon,
  aside,
  description,
  actions,
  actionsRef,
  wrapActions = false,
  children,
}: PageHeadingProps) {
  return (
    <div data-page-header className="mb-4">
      <div
        className={
          wrapActions
            ? "flex min-h-9 flex-wrap items-center justify-between gap-3"
            : "flex min-h-9 items-center justify-between gap-4"
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {title === undefined ? (
            <SkeletonLine className={cn("w-48", TITLE_CLASS[variant])} />
          ) : (
            <h1 className={cn("flex items-center gap-2", TITLE_CLASS[variant])}>
              {icon}
              {title}
            </h1>
          )}
          {aside}
        </div>
        {(actions || actionsRef) && (
          <div
            ref={actionsRef}
            data-page-actions
            className={cn(
              "flex items-center gap-2",
              wrapActions ? "max-w-full flex-wrap" : "shrink-0",
            )}
          >
            {actions}
          </div>
        )}
      </div>
      {description && <div className="text-muted-foreground mt-1 text-sm">{description}</div>}
      {children}
    </div>
  );
}

/** The page's title, its one `<h1>`, and its trail, which the shell header draws. */
export function PageHeader({
  breadcrumbs,
  ...heading
}: Omit<PageHeadingProps, "actionsRef"> & { breadcrumbs?: BreadcrumbEntry[] }) {
  useBreadcrumb(breadcrumbs ?? []);
  return <PageHeading {...heading} />;
}
