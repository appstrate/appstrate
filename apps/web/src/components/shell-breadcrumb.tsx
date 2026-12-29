// SPDX-License-Identifier: Apache-2.0

/** The header trail: the current page's (see `breadcrumb-store`). */
import { Fragment, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { breadcrumbStore } from "@/stores/breadcrumb-store";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useCanReach } from "@/hooks/use-can-reach";
import { cn } from "@appstrate/ui/cn";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@appstrate/ui/components/breadcrumb";

/** The header's slot element, which `ShellTrailContent` fills. */
const trailSlot = createStore<{ element: HTMLElement | null }>(() => ({ element: null }));

function registerTrailSlot(element: HTMLElement | null) {
  if (!element) return;
  trailSlot.setState({ element });
  return () => trailSlot.setState((s) => (s.element === element ? { element: null } : s));
}

/**
 * What a page shows in its `slot` trail entry. It is rendered where the page
 * renders it, so it reads the page's context, and portalled into the header.
 */
export function ShellTrailContent({ children }: { children: ReactNode }) {
  const element = useStore(trailSlot, (s) => s.element);
  return element && createPortal(children, element);
}

/**
 * A parent of the trail: a link where the caller may open it, else its name alone. Its own
 * component so the reach check (an organization's permissions) is asked only of a trail that
 * links somewhere: the Instance shell's pages, signed out included, link nowhere.
 */
function CrumbLink({ href, label }: { href: string; label: string }) {
  const canReach = useCanReach();
  return canReach(href) ? (
    <BreadcrumbLink className="truncate" render={<Link to={href} />}>
      {label}
    </BreadcrumbLink>
  ) : (
    <span className="truncate">{label}</span>
  );
}

/** The trail, in every shell's header; it titles the browser tab too. */
export function ShellBreadcrumb() {
  const { t } = useTranslation("common");
  const entries = useStore(breadcrumbStore, (s) => s.entries);
  useDocumentTitle(entries);

  return (
    <Breadcrumb
      aria-label={t("nav.breadcrumb")}
      data-trail
      className="flex min-w-0 flex-1 overflow-hidden"
    >
      <BreadcrumbList className="min-w-0 flex-nowrap gap-1.5 sm:gap-1.5">
        {entries.map((crumb, i) => (
          // A phone's header, or one a docked panel narrows, has room for where you are: the last
          // segment alone.
          <Fragment key={i}>
            {i > 0 && (
              <BreadcrumbSeparator className="text-border shrink-0 select-none max-md:hidden @max-xl/bar:hidden">
                /
              </BreadcrumbSeparator>
            )}
            <BreadcrumbItem
              className={cn(
                // The parents give way first, down to a first letter or two: never a bare separator.
                i < entries.length - 1
                  ? "min-w-8 shrink-[999999] max-md:hidden @max-xl/bar:hidden"
                  : "min-w-0",
              )}
            >
              {crumb.slot ? (
                <div ref={registerTrailSlot} className="flex min-w-0 items-center gap-2" />
              ) : crumb.href ? (
                <CrumbLink href={crumb.href} label={crumb.label} />
              ) : i < entries.length - 1 ? (
                // A parent with no page left to open.
                <span className="truncate">{crumb.label}</span>
              ) : (
                // Last segment: where you are, so it carries the weight.
                <BreadcrumbPage className="truncate font-semibold">{crumb.label}</BreadcrumbPage>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
