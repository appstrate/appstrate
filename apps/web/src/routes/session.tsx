// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-refresh/only-export-components -- a route table: the few local elements are route-only, never hot-reloaded on their own */

/**
 * The root table: the app's one route tree. Signed in, the session route draws the signed-in app;
 * otherwise the tree of the reader's session state, matched at the same address.
 */

import {
  createRoutesFromElements,
  matchRoutes,
  Navigate,
  Outlet,
  renderMatches,
  Route,
  useLocation,
  type RouteObject,
} from "react-router";
import { useEffect } from "react";
import type { AppConfigFeatures } from "@appstrate/shared-types";
import { BootScreen } from "../components/boot-screen";
import { ErrorBoundary } from "../components/error-boundary";
import { PendingPairingsWatcher } from "../components/pending-pairings-watcher";
import { useAppConfig } from "../hooks/use-app-config";
import { useAuth, useCanCreateOrg } from "../hooks/use-auth";
import { UnsavedChangesGuard } from "../hooks/use-unsaved-changes";
import { orgLessEntry } from "../lib/onboarding-entry";
import { useOrg } from "../hooks/use-org";
import { NotFoundPage, OrgScopeGate } from "../components/route-gate";
import { useRouteHandle } from "../hooks/use-route-handle";
import { InstanceShell } from "../shells/instance-shell";
import { ChangeFeed } from "../hooks/use-change-feed";
import { HostedConnectPage } from "../pages/hosted-connect";
import { AppToaster } from "../components/app-toaster";
import { accountRoutes } from "./account";
import { organizationRoutes } from "./organization";
import { workRoutes } from "./work";
import {
  claimRoutes,
  magicLinkConfirmRoutes,
  signedInInstanceRoutes,
  signedOutRoutes,
  verifyEmailRoutes,
} from "./instance";

/** The reader's session as the routes see it: each state mounts its own tree. */
type SessionState = "claim" | "signed-out" | "unverified" | "signed-in";

/** A state with no signed-in, verified reader. */
type AuthState = Exclude<SessionState, "signed-in">;

function sessionStateOf(
  user: { emailVerified: boolean } | null,
  features: AppConfigFeatures,
): SessionState {
  // A pending unattended-install token funnels every unauthenticated route into `/claim`;
  // the redeem route owns its own gate server-side.
  if (!user) return features.bootstrapTokenPending ? "claim" : "signed-out";
  // Authenticated but email not verified -- block access until verified
  return features.smtp && !user.emailVerified ? "unverified" : "signed-in";
}

function OrgGate() {
  const { orgs, loading } = useOrg();
  const canCreateOrg = useCanCreateOrg();
  const { orgLess } = useRouteHandle();

  if (orgLess) return <Outlet />;

  if (loading) {
    return <BootScreen />;
  }

  // No orgs at all -- redirect to onboarding (or to "waiting for invitation"
  // when this user may not create one, the closed mode).
  if (orgs.length === 0) {
    return <Navigate to={orgLessEntry(canCreateOrg)} replace />;
  }

  // The organization a page works in is the one its address names (`OrgScopeGate`).
  return <Outlet />;
}

function SignedInFrame() {
  return (
    <>
      <AppToaster />
      {/* Outside OrgGate and the shells so an in-flight OAuth pairing completes on any route. */}
      <PendingPairingsWatcher />
      {/* One change feed for every shell: the database's announcements keep the cache fresh. */}
      <ChangeFeed />
      <Outlet />
    </>
  );
}

/** The tree a state with no signed-in, verified reader draws in place of the signed-in app. */
export function authRoutes(state: AuthState, oidc: boolean): RouteObject[] {
  switch (state) {
    case "claim":
      return createRoutesFromElements(claimRoutes);
    case "signed-out":
      return createRoutesFromElements(signedOutRoutes(oidc));
    case "unverified":
      return createRoutesFromElements(
        <Route
          element={
            <>
              <AppToaster />
              <Outlet />
            </>
          }
        >
          {verifyEmailRoutes}
        </Route>,
      );
  }
}

/** Signed in, a `?redirect` to a trusted origin leaves the app for it. */
function useExternalRedirect(isAuthenticated: boolean) {
  const { trustedOrigins } = useAppConfig();

  useEffect(() => {
    if (!isAuthenticated) return;

    const params = new URLSearchParams(window.location.search);
    const redirect = params.get("redirect");
    if (!redirect) return;

    try {
      const url = new URL(redirect);
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        trustedOrigins.includes(url.origin)
      ) {
        window.location.assign(url.href);
      }
    } catch {
      // Invalid URL -- ignore
    }
  }, [isAuthenticated, trustedOrigins]);
}

/** The root frame: the boot screen until the session is read, then the address's page. */
function AppRoot() {
  const { user, loading } = useAuth();
  useExternalRedirect(!!user);
  if (loading) return <BootScreen />;
  return (
    <>
      <UnsavedChangesGuard />
      <ErrorBoundary>
        <Outlet />
      </ErrorBoundary>
    </>
  );
}

/**
 * Signed in, the signed-in app (its child routes); otherwise its state's tree, matched apart:
 * `renderMatches` rather than descendant `<Routes>`, which warn under a pathless parent.
 */
function SessionRoot({ trees }: { trees: Record<AuthState, RouteObject[]> }) {
  const { user } = useAuth();
  const { features } = useAppConfig();
  const location = useLocation();
  const state = sessionStateOf(user, features);
  if (state === "signed-in") return <Outlet />;
  return renderMatches(matchRoutes(trees[state], location));
}

/** The app's route tree, the one router `main.tsx` mounts; `oidc` mounts the hosted-auth callback. */
export function appRoutes(oidc: boolean): RouteObject[] {
  const trees = {
    claim: authRoutes("claim", oidc),
    "signed-out": authRoutes("signed-out", oidc),
    unverified: authRoutes("unverified", oidc),
  };
  return createRoutesFromElements(
    <Route element={<AppRoot />}>
      {/* Hosted connect portal: outside the session's tree because it authenticates via its own
          httpOnly page cookie, so it must work for embedded end-users with no Better Auth user. It
          is no page of the platform's four levels: an end-user's form, opened by a third party,
          never drawn in a shell that would show the browser's own session (its user menu, its
          trail). */}
      <Route path="/connect" element={<HostedConnectPage />} />
      {magicLinkConfirmRoutes}
      <Route element={<SessionRoot trees={trees} />}>
        <Route element={<SignedInFrame />}>
          {/* The four levels' tables: how a page looks is decided by the shell each table mounts
              as its layout. */}
          <Route element={<OrgGate />}>
            {signedInInstanceRoutes(oidc)}
            {accountRoutes}
            {/* An organization the reader does not have names no organization to draw: the
                address is said not to exist in the Instance shell. */}
            <Route
              path="/o/:org"
              element={
                <OrgScopeGate
                  unknown={
                    <InstanceShell>
                      <NotFoundPage />
                    </InstanceShell>
                  }
                />
              }
            >
              {organizationRoutes}
              {workRoutes}
            </Route>
          </Route>
        </Route>
      </Route>
    </Route>,
  );
}
