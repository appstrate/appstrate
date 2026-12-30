// SPDX-License-Identifier: Apache-2.0

/** The header trail: the current page's (see `breadcrumb-store`). */
import { Fragment, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { breadcrumbStore, type BreadcrumbEntry } from "@/stores/breadcrumb-store";
import { PackageIcon } from "@/components/package-icon";
import { SkeletonLine } from "@/components/skeleton-line";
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
import { Skeleton } from "@appstrate/ui/components/skeleton";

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
function CrumbLink({ href, crumb }: { href: string; crumb: BreadcrumbEntry }) {
  const canReach = useCanReach();
  return canReach(href) ? (
    <BreadcrumbLink
      className={crumbClass(crumb)}
      title={crumb.agent ? crumb.label : undefined}
      render={<Link to={href} />}
    >
      <CrumbName crumb={crumb} />
    </BreadcrumbLink>
  ) : (
    <span className={crumbClass(crumb)}>
      <CrumbName crumb={crumb} />
    </span>
  );
}

const crumbClass = (crumb: BreadcrumbEntry) =>
  crumb.agent === undefined ? "truncate" : "flex min-w-0 items-center gap-2";

/** An ancestor's name, after its tile when it is an agent; the tile alone in a narrow header. */
export function CrumbName({ crumb: { agent, label } }: { crumb: BreadcrumbEntry }) {
  if (agent === undefined) return label;
  if (agent === null)
    return (
      <>
        <Skeleton className="size-7 shrink-0 rounded-md" />
        <SkeletonLine className="w-28 max-md:hidden @max-xl/bar:hidden" />
      </>
    );
  return (
    <>
      <PackageIcon type="agent" {...agent} size="sm" className="shrink-0" />
      <span className="truncate max-md:sr-only @max-xl/bar:sr-only">{label}</span>
    </>
  );
}

/**
 * Where the parent `i` leaves a header with no room for it: sooner before an agent, for its name to be
 * read, and an agent's tile last of all, for the number of its run.
 */
const leavesClass = (entries: readonly BreadcrumbEntry[], i: number) => {
  if (entries[i]!.agent !== undefined) return "@max-sm/bar:hidden";
  return entries[i + 1]?.agent === undefined
    ? "max-md:hidden @max-xl/bar:hidden"
    : "max-md:hidden @max-4xl/bar:hidden";
};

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
          // segment, after the tile of the agent it belongs to.
          <Fragment key={i}>
            {i > 0 && (
              <BreadcrumbSeparator
                className={cn("text-border shrink-0 select-none", leavesClass(entries, i - 1))}
              >
                /
              </BreadcrumbSeparator>
            )}
            <BreadcrumbItem
              className={cn(
                // The parents give way first, down to a first letter or two: never a bare separator.
                i === entries.length - 1
                  ? "min-w-0"
                  : cn(
                      "shrink-[999999]",
                      crumb.agent === undefined
                        ? "min-w-8"
                        : "min-w-14 max-md:min-w-7 @max-xl/bar:min-w-7",
                      leavesClass(entries, i),
                    ),
              )}
            >
              {crumb.slot ? (
                <div ref={registerTrailSlot} className="flex min-w-0 items-center gap-2" />
              ) : crumb.href ? (
                <CrumbLink href={crumb.href} crumb={crumb} />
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
