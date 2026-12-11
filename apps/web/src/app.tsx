// SPDX-License-Identifier: Apache-2.0

import { useEffect, Suspense } from "react";
import { Routes, Route, useLocation, useSearchParams, Navigate } from "react-router-dom";
import { RootRedirect, OrgHomeRedirect, HomeSkeleton } from "./pages/home-page";
import { InviteAcceptPage } from "./pages/invite-accept";
import { LoginPage } from "./pages/login";
import { RegisterPage } from "./pages/register";
import { ClaimPage } from "./pages/claim";
import { VerifyEmailPage } from "./pages/verify-email";
import { ForgotPasswordPage } from "./pages/forgot-password";
import { ResetPasswordPage } from "./pages/reset-password";
import { MagicLinkPage } from "./pages/magic-link";
import { MagicLinkConfirmPage } from "./pages/magic-link-confirm";
import { ErrorBoundary } from "./components/error-boundary";
import { HostedAuthGate } from "./components/hosted-auth-gate";
import { lazyPage } from "./lib/lazy-chunk";
import { PendingPairingsWatcher } from "./components/pending-pairings-watcher";
import { useAuth, useCanCreateOrg } from "./hooks/use-auth";
import { signedOutDestination } from "./lib/auth-flow";
import { orgLessEntry } from "./lib/onboarding-entry";
import { useAppConfig } from "./hooks/use-app-config";
import { useOrg } from "./hooks/use-org";
import { NotFoundPage, OrgScopeGate } from "./components/route-gate";
import { Spinner } from "@appstrate/ui/components/spinner";
import { HostedConnectPage } from "./pages/hosted-connect";
import { AppToaster } from "./components/app-toaster";
import { WorkFrame } from "./frames/work-frame";
import { accountRoutes } from "./routes/account";
import { organizationRoutes } from "./routes/organization";
import { workRoutes } from "./routes/work";

// Module pages are lazy-loaded so a disabled module's bundle is never fetched
// (zero-footprint): `RouteGate` renders its unavailable state when the `feature` is off.
const AuthCallbackPage = lazyPage(
  () => import("./modules/oidc/pages/auth-callback"),
  "AuthCallbackPage",
);
const WelcomePage = lazyPage(() => import("./pages/welcome"), "WelcomePage");
const OnboardingCreateStep = lazyPage(
  () => import("./pages/onboarding/create-step"),
  "OnboardingCreateStep",
);
const OnboardingPlanStep = lazyPage(
  () => import("./pages/onboarding/plan-step"),
  "OnboardingPlanStep",
);
const OnboardingModelStep = lazyPage(
  () => import("./pages/onboarding/model-step"),
  "OnboardingModelStep",
);
const OnboardingMembersStep = lazyPage(
  () => import("./pages/onboarding/members-step"),
  "OnboardingMembersStep",
);
const OnboardingDoneStep = lazyPage(
  () => import("./pages/onboarding/done-step"),
  "OnboardingDoneStep",
);
const OnboardingWaitingStep = lazyPage(
  () => import("./pages/onboarding/waiting-step"),
  "OnboardingWaitingStep",
);

/** A lazy screen outside the shell (welcome, onboarding): it waits like the boot does. */
function PreShellRoute({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<BootScreen />}>{children}</Suspense>;
}

/** The screens outside the shell, in the order of the onboarding. */
const PRE_SHELL_PAGES = [
  ["/welcome", WelcomePage],
  ["/onboarding/waiting", OnboardingWaitingStep],
  ["/onboarding/create", OnboardingCreateStep],
  ["/onboarding/plan", OnboardingPlanStep],
  ["/onboarding/model", OnboardingModelStep],
  ["/onboarding/members", OnboardingMembersStep],
  ["/onboarding/complete", OnboardingDoneStep],
] as const;

/**
 * Signed-out auth-entry routes go through `HostedAuthGate`: in OIDC mode it redirects to the
 * hosted page before the native form mounts. `/register` stays mounted when `signupDisabled`
 * so an invited address can sign up; the real barrier is server-side
 * (`databaseHooks.user.create.before`).
 */
const AUTH_GATE_PAGES = [
  ["/login", LoginPage, "login"],
  ["/register", RegisterPage, "signup"],
  ["/forgot-password", ForgotPasswordPage, "login"],
  ["/reset-password", ResetPasswordPage, "login"],
  ["/magic-link", MagicLinkPage, "login"],
] as const;

/** Mounted signed out AND signed in: the session cookie is already set when the browser lands, so the stashed `returnTo` is consumed on either tree. */
const authCallbackRoute = (
  <Route
    path="/auth/callback"
    element={
      <PreShellRoute>
        <AuthCallbackPage />
      </PreShellRoute>
    }
  />
);

/** The one boot placeholder every gate renders, so a visitor sees a single uninterrupted spinner. */
function BootScreen() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <Spinner />
    </div>
  );
}

/** Routes that don't require an org to be selected. */
const ORG_GATE_BYPASS = ["/welcome", "/onboarding", "/invite", "/auth/callback"];

/**
 * SECURITY: accept only same-origin relative paths (open-redirect guard for a `returnTo`
 * that may come from an attacker-controlled email). Rejects protocol-relative and
 * absolute-scheme values, including the backslash bypass (`/\evil.com`) that browsers
 * normalize to `//evil.com`; mirrors the OIDC redirect sanitizer. Malformed falls through to `/`.
 */
function sanitizeReturnTo(raw: string | null): string | undefined {
  if (!raw || !raw.startsWith("/")) return undefined;
  const normalized = raw.replace(/\\/g, "/");
  // Protocol-relative (`//host`) after backslash normalization → reject.
  if (normalized.startsWith("//")) return undefined;
  return raw;
}

function AuthLoginReturnToBridge() {
  const [params] = useSearchParams();
  const from = sanitizeReturnTo(params.get("returnTo"));
  return <Navigate to="/login" replace state={from ? { from } : undefined} />;
}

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

function SignedOutFallback() {
  const { search } = useLocation();
  return <Navigate to={signedOutDestination(search)} replace />;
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
  // httpOnly page cookie, so it must work for embedded end-users with no Better Auth user.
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
        <MagicLinkConfirmPage />
      </ErrorBoundary>
    );
  }

  // A pending unattended-install token funnels every unauthenticated route into `/claim`;
  // the redeem route owns its own gate server-side.
  if (!user && features.bootstrapTokenPending) {
    return (
      <ErrorBoundary>
        <Routes>
          <Route path="/claim" element={<ClaimPage />} />
          <Route path="*" element={<Navigate to="/claim" replace />} />
        </Routes>
      </ErrorBoundary>
    );
  }

  if (!user) {
    return (
      <ErrorBoundary>
        <Routes>
          {AUTH_GATE_PAGES.map(([path, Page, starter]) => (
            <Route
              key={path}
              path={path}
              element={
                <HostedAuthGate starter={starter}>
                  <Page />
                </HostedAuthGate>
              }
            />
          ))}
          {/* Server-rendered flows (device-flow `/activate`) land here with `?returnTo=`;
              the bridge moves it into `state.from` for `LoginPage`. */}
          <Route path="/auth/login" element={<AuthLoginReturnToBridge />} />
          {features.oidc && authCallbackRoute}
          {/* `/verify-email` is deliberately NOT gated: in OIDC + SMTP mode the server-rendered
              register flow routes unauthenticated visitors here (see verify-email.tsx). */}
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          {/* `/invite/:token` is NOT wrapped: it drives `useHostedAuthRedirect` itself (invite-accept.tsx). */}
          <Route path="/invite/:token" element={<InviteAcceptPage />} />
          <Route path="*" element={<SignedOutFallback />} />
        </Routes>
      </ErrorBoundary>
    );
  }

  // Authenticated but email not verified -- block access until verified
  if (features.smtp && !user.emailVerified) {
    return (
      <ErrorBoundary>
        <AppToaster />
        <VerifyEmailPage />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <AppToaster />
      {/* Outside OrgGate/MainLayout so an in-flight OAuth pairing completes on any route. */}
      <PendingPairingsWatcher />
      <OrgGate>
        <Routes>
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/register" element={<Navigate to="/" replace />} />
          {features.oidc && authCallbackRoute}
          <Route path="/invite/:token" element={<InviteAcceptPage />} />
          {PRE_SHELL_PAGES.map(([path, Page]) => (
            <Route
              key={path}
              path={path}
              element={
                <PreShellRoute>
                  <Page />
                </PreShellRoute>
              }
            />
          ))}
          <Route path="/" element={<RootRedirect />} />
          {accountRoutes}
          <Route path="/o/:org" element={<OrgScopeGate pending={<HomeSkeleton />} />}>
            <Route index element={<OrgHomeRedirect />} />
            {organizationRoutes}
            <Route element={<WorkFrame />}>{workRoutes}</Route>
            <Route path="*" element={<NotFoundPage />} />
          </Route>
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </OrgGate>
    </ErrorBoundary>
  );
}
