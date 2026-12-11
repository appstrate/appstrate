// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Lock, SearchX } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { usePermissions } from "../hooks/use-permissions";
import { useRouteVerdict } from "../hooks/use-can-reach";
import { useOrg } from "../hooks/use-org";
import { useCurrentOrgId, useStudioSpace } from "../hooks/use-scope";
import { useSpaces } from "../hooks/use-spaces";
import { ALL_SPACES } from "../lib/addresses";
import { acceptsScope, type RoutePath } from "../lib/route-access";
import { isSpaceEnterable } from "../lib/space-lists";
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

/** The address matches no route, or names a scope the reader cannot open: said, with the way home. */
export function NotFoundPage() {
  const { t } = useTranslation("common");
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
 * slug or an organization the reader does not belong to is the not-found screen, never a redirect.
 */
export function OrgScopeGate({ pending }: { pending: ReactNode }) {
  const { loading } = useOrg();
  const orgId = useCurrentOrgId();
  if (orgId) return <Outlet />;
  return loading ? <>{pending}</> : <NotFoundPage />;
}

/**
 * `/o/:org/s/:space`: a space segment the grammar refuses, or a space the reader cannot enter, is
 * the not-found screen; `all` always opens.
 */
export function SpaceScopeGate({ pending }: { pending: ReactNode }) {
  const space = useStudioSpace();
  const { data: spaces, isError } = useSpaces();
  if (space === null) return <NotFoundPage />;
  if (space === ALL_SPACES) return <Outlet />;
  if (!spaces && !isError) return <>{pending}</>;
  const enterable = spaces?.some((s) => s.id === space && isSpaceEnterable(s));
  return enterable ? <Outlet /> : <NotFoundPage />;
}
