// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, type ReactNode } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import { Lock, SearchX } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { usePermissions } from "../hooks/use-permissions";
import { useBreadcrumb } from "../stores/breadcrumb-store";
import { useRouteVerdict } from "../hooks/use-can-reach";
import { useCurrentOrgId, useStudioSpace } from "../hooks/use-scope";
import { useStudioScopeVerdict } from "../hooks/use-current-space";
import { cacheHoldsOtherOrg, cacheOrgStore, enterOrg } from "../lib/cache-org";
import { acceptsScope, type RoutePath } from "../lib/route-access";
import { routeOf } from "../lib/route-match";
import { slugFormOf } from "../lib/addresses";
import { orgSlugStore } from "../lib/request-scope";
import { EmptyState } from "./page-states";

/**
 * Refuses to MOUNT a page the reader may not open, so its queries never fire a row of 403s behind
 * a blank panel. Not a security boundary: the server's guards are. Asked of the page the URL lands
 * on too, since a layout mounts before its child's gate.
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

  if (!acceptsScope(path, space) || !acceptsScope(landing, space)) return <NotFoundPage />;
  if (absent) return <UnavailableState />;
  if (verdict === "granted") return <>{children}</>;
  // An unloaded permission set answers `false` for everything.
  if (!ready) return <>{pending}</>;
  return <NoAccessState />;
}

/** The "you do not have access to this" panel, also drawn by pages gated on something else. */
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

/** The address matches no route or names a scope the reader cannot open; its trail titles the tab. */
export function NotFoundPage() {
  const { t } = useTranslation("common");
  useBreadcrumb([{ label: t("access.unavailable") }]);
  return (
    <UnavailableState>
      <Button variant="outline" size="sm" render={<Link to="/" />}>
        {t("nav.home")}
      </Button>
    </UnavailableState>
  );
}

/**
 * `/o/:org`: an organization the reader does not belong to is `unknown`, never a redirect. One of
 * theirs named by its id (a stored or sent link) is replaced by the same address under its slug.
 * The layout effect drops another organization's cached answers before paint, however the address
 * changed; the shells stay mounted, only their pages wait (`OrgPagesOutlet`).
 */
export function OrgScopeGate({ unknown }: { unknown: ReactNode }) {
  const orgId = useCurrentOrgId();
  const queryClient = useQueryClient();
  const { pathname, search, hash } = useLocation();
  const slugs = useStore(orgSlugStore, (s) => s.ids);
  useLayoutEffect(() => {
    if (orgId) enterOrg(queryClient, orgId);
  }, [orgId, queryClient]);
  if (orgId) return <Outlet />;
  const known = Object.entries(slugs).map(([slug, id]) => ({ id, slug }));
  const slugForm = slugFormOf(pathname, known);
  return slugForm ? <Navigate to={`${slugForm}${search}${hash}`} replace /> : <>{unknown}</>;
}

/** A shell's page outlet, empty while the cache still holds another organization's answers. */
export function OrgPagesOutlet() {
  const orgId = useCurrentOrgId();
  const cachedOrg = useStore(cacheOrgStore, (s) => s.orgId);
  return orgId && cacheHoldsOtherOrg(cachedOrg, orgId) ? null : <Outlet />;
}

/** `/o/:org/s/:space`: a malformed space or one the reader cannot enter is not found; `all` opens. */
export function SpaceScopeGate({ pending }: { pending: ReactNode }) {
  const { verdict } = useStudioScopeVerdict();
  if (verdict === "pending") return <>{pending}</>;
  return verdict === "accepted" ? <Outlet /> : <NotFoundPage />;
}
