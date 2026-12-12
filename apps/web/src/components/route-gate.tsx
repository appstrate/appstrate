// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, type ReactNode } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import { Lock, SearchX } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { usePermissions } from "../hooks/use-permissions";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";
import { useRouteVerdict } from "../hooks/use-can-reach";
import { useOrg } from "../hooks/use-org";
import { useCurrentOrgId, useStudioSpace } from "../hooks/use-scope";
import { useStudioScopeVerdict } from "../hooks/use-current-space";
import { cacheHoldsOtherOrg, cacheOrgStore, enterOrg } from "../lib/cache-org";
import { acceptsScope, type RoutePath } from "../lib/route-access";
import { routeOf } from "../lib/route-match";
import { EmptyState } from "./page-states";

/**
 * Route-level gate, read off the route's declaration in `lib/route-access.ts`:
 * it refuses to MOUNT the page, so its queries never fire a row of 403s behind
 * a blank panel. Not a security boundary — the server's guards are. A route
 * that does not exist here (module not loaded, team-space page in a personal
 * space) says so, never a silent redirect. Asked of the page the URL lands on
 * too: a layout mounts before its child's gate.
 */
export function RouteGate({
  path,
  pending,
  children,
}: {
  path: RoutePath;
  /** Drawn while the permissions load: the page's own skeleton. */
  pending: ReactNode;
  children: ReactNode;
}) {
  const { ready } = usePermissions();
  const verdictOf = useRouteVerdict();
  const { pathname } = useLocation();
  const space = useStudioSpace();
  const verdict = verdictOf(path);
  const landing = routeOf(pathname) ?? path;
  const absent = verdict === "absent" ? path : verdictOf(landing) === "absent" ? landing : null;

  // A scope the route does not take (space settings under `/s/all`) is an address that does not exist.
  if (!acceptsScope(path, space) || !acceptsScope(landing, space)) return <NotFoundPage />;
  if (absent) return <UnavailableState />;
  if (verdict === "granted") return <>{children}</>;
  // An unloaded permission set answers `false` for everything.
  if (!ready) return <>{pending}</>;
  return <NoAccessState />;
}

/**
 * The "you do not have access to this" panel, shared by every gated route —
 * and by the package editor, which is NOT gated on the current space (write
 * authority is the package's home) and so renders it from `home_writable` once
 * the detail has loaded.
 */
export function NoAccessState() {
  const { t } = useTranslation("common");
  return <EmptyState message={t("access.denied")} hint={t("access.deniedHint")} icon={Lock} />;
}

/** "This page does not exist here": a typo, a module the instance does not load, a team-space page in a personal space. */
export function UnavailableState({ children }: { children?: ReactNode }) {
  const { t } = useTranslation("common");
  return (
    <EmptyState message={t("access.unavailable")} hint={t("access.unavailableHint")} icon={SearchX}>
      {children}
    </EmptyState>
  );
}

/**
 * The address matches no route, or names a scope the reader cannot open: said, with the way home,
 * inside the shell of the address's level. Its trail names it, so the header and the tab do too.
 */
export function NotFoundPage() {
  const { t } = useTranslation("common");
  usePageBreadcrumb([{ label: t("access.unavailable") }]);
  return (
    <UnavailableState>
      <Button variant="outline" size="sm" render={<Link to="/" />}>
        {t("nav.home")}
      </Button>
    </UnavailableState>
  );
}

/**
 * `/o/:org`: the organization the address names, resolved against the reader's list. An unknown
 * slug or an organization the reader does not belong to is `unknown` (the not-found screen, in the
 * shell the caller picks), never a redirect.
 *
 * The cache follows the organization the address resolves (`lib/cache-org.ts`), however the
 * address changed: the layout effect (`enterOrg`) drops another organization's answers before
 * paint, and remembers the organization as the last one opened, where `/` returns. The
 * shells stay mounted across the change (their chrome reads keys carrying the organization); only
 * their pages wait for the cache (`OrgPagesOutlet`).
 */
export function OrgScopeGate({ pending, unknown }: { pending: ReactNode; unknown: ReactNode }) {
  const { loading } = useOrg();
  const orgId = useCurrentOrgId();
  const queryClient = useQueryClient();
  useLayoutEffect(() => {
    if (orgId) enterOrg(queryClient, orgId);
  }, [orgId, queryClient]);
  if (orgId) return <Outlet />;
  return <>{loading ? pending : unknown}</>;
}

/**
 * A shell's page outlet. Under an organization's address, while the cache still holds another
 * organization's answers, the pages are not mounted, so none reads the previous organization's
 * rows; `OrgScopeGate` settles the cache in the same commit, before paint. The shell around it,
 * the switcher's open panel included, is not remounted. Outside an organization (the Account
 * shell) it is the outlet.
 */
export function OrgPagesOutlet() {
  const orgId = useCurrentOrgId();
  const cachedOrg = useStore(cacheOrgStore, (s) => s.orgId);
  return orgId && cacheHoldsOtherOrg(cachedOrg, orgId) ? null : <Outlet />;
}

/**
 * `/o/:org/s/:space`: a space segment the grammar refuses, or a space the reader cannot enter, is
 * the not-found screen; `all` always opens.
 */
export function SpaceScopeGate({ pending }: { pending: ReactNode }) {
  const { verdict } = useStudioScopeVerdict();
  if (verdict === "pending") return <>{pending}</>;
  return verdict === "accepted" ? <Outlet /> : <NotFoundPage />;
}
