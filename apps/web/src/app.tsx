// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { Routes, Route, useLocation, Navigate } from "react-router-dom";
import { HomeSkeleton } from "./pages/home-page";
import { BootScreen } from "./components/boot-screen";
import { ErrorBoundary } from "./components/error-boundary";
import { PendingPairingsWatcher } from "./components/pending-pairings-watcher";
import { useAuth, useCanCreateOrg } from "./hooks/use-auth";
import { orgLessEntry } from "./lib/onboarding-entry";
import { useAppConfig } from "./hooks/use-app-config";
import { useOrg } from "./hooks/use-org";
import { NotFoundPage, OrgScopeGate } from "./components/route-gate";
import { InstanceShell } from "./shells/instance-shell";
import { HostedConnectPage } from "./pages/hosted-connect";
import { AppToaster } from "./components/app-toaster";
import { accountRoutes } from "./routes/account";
import { organizationRoutes } from "./routes/organization";
import { workRoutes } from "./routes/work";
import {
  claimRoutes,
  magicLinkConfirmRoutes,
  signedInInstanceRoutes,
  signedOutRoutes,
  verifyEmailRoutes,
} from "./routes/instance";

/**
 * Routes that don't require an org to be selected. `/onboarding/*` here is the org-less steps
 * (create, waiting); `/o/<org>/onboarding/*` goes through the gate like any organization address.
 */
const ORG_GATE_BYPASS = ["/welcome", "/onboarding", "/invite", "/auth/callback"];

function OrgGate({ children }: { children: React.ReactNode }) {
  const { orgs, loading } = useOrg();
  const canCreateOrg = useCanCreateOrg();
  const location = useLocation();

  if (
    ORG_GATE_BYPASS.some((p) => location.pathname === p || location.pathname.startsWith(`${p}/`))
  ) {
    return <>{children}</>;
  }

  if (loading) {
    return <BootScreen />;
  }

  // No orgs at all -- redirect to onboarding (or to "waiting for invitation"
  // when this user may not create one, the closed mode).
  if (orgs.length === 0) {
    return <Navigate to={orgLessEntry(canCreateOrg)} replace />;
  }

  // The organization a page works in is the one its address names (`OrgScopeGate`).
  return <>{children}</>;
}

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

export function App() {
  const { user, loading } = useAuth();
  const { features } = useAppConfig();
  const location = useLocation();
  useExternalRedirect(!!user);

  if (loading) {
    return <BootScreen />;
  }

  // Hosted connect portal: rendered before every gate because it authenticates via its own
  // httpOnly page cookie, so it must work for embedded end-users with no Better Auth user. It is
  // no page of the platform's four levels: an end-user's form, opened by a third party, never
  // drawn in a shell that would show the browser's own session (its user menu, its trail).
  if (location.pathname === "/connect") {
    return (
      <ErrorBoundary>
        <HostedConnectPage />
      </ErrorBoundary>
    );
  }

  // Honoured whoever is signed in: the link's account replaces the session.
  if (location.pathname === "/magic-link/confirm") {
    return (
      <ErrorBoundary>
        <Routes>{magicLinkConfirmRoutes}</Routes>
      </ErrorBoundary>
    );
  }

  // A pending unattended-install token funnels every unauthenticated route into `/claim`;
  // the redeem route owns its own gate server-side.
  if (!user && features.bootstrapTokenPending) {
    return (
      <ErrorBoundary>
        <Routes>{claimRoutes}</Routes>
      </ErrorBoundary>
    );
  }

  if (!user) {
    return (
      <ErrorBoundary>
        <Routes>{signedOutRoutes(!!features.oidc)}</Routes>
      </ErrorBoundary>
    );
  }

  // Authenticated but email not verified -- block access until verified
  if (features.smtp && !user.emailVerified) {
    return (
      <ErrorBoundary>
        <AppToaster />
        <Routes>{verifyEmailRoutes}</Routes>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <AppToaster />
      {/* Outside OrgGate and the shells so an in-flight OAuth pairing completes on any route. */}
      <PendingPairingsWatcher />
      <OrgGate>
        {/* The four levels' tables: which apply is decided here, how a page looks by the shell
            each table mounts as its layout. */}
        <Routes>
          {signedInInstanceRoutes(!!features.oidc)}
          {accountRoutes}
          {/* An organization the reader does not have names no organization to draw: the address
              is said not to exist in the Instance shell. */}
          <Route
            path="/o/:org"
            element={
              <OrgScopeGate
                pending={<HomeSkeleton />}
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
        </Routes>
      </OrgGate>
    </ErrorBoundary>
  );
}
