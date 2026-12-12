// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-refresh/only-export-components -- a route table: the few local elements are route-only, never hot-reloaded on their own */

/**
 * The Instance table: every address that names no organization, outside `/account` — signing in,
 * claiming, accepting an invitation, the e-mail check, the welcome, the onboarding's steps before
 * an organization exists, `/` and an address that does not exist. Signed out and signed in draw
 * different trees, so there is one table per state; `App` picks it, and each mounts the Instance
 * shell once, as its layout. The onboarding's steps that configure an organization name it
 * (`/o/<org>/onboarding/<step>`): they are the Organization table's.
 */

import { Suspense, type ReactNode } from "react";
import { Navigate, Route, useLocation, useSearchParams } from "react-router-dom";
import { useStore } from "zustand";
import { authStore } from "../stores/auth-store";
import { HeadingFormSkeleton } from "../components/loading-skeletons";
import { NotFoundPage } from "../components/route-gate";
import { HostedAuthGate } from "../components/hosted-auth-gate";
import { InviteAcceptPage } from "../pages/invite-accept";
import { LoginPage } from "../pages/login";
import { RegisterPage } from "../pages/register";
import { ClaimPage } from "../pages/claim";
import { VerifyEmailPage } from "../pages/verify-email";
import { ForgotPasswordPage } from "../pages/forgot-password";
import { ResetPasswordPage } from "../pages/reset-password";
import { MagicLinkPage } from "../pages/magic-link";
import { MagicLinkConfirmPage } from "../pages/magic-link-confirm";
import { RootRedirect } from "../pages/home-page";
import { InstanceShell } from "../shells/instance-shell";
import { SHELL_ROUTE_ID } from "./page-route";
import { sanitizeReturnTo, signedInLoginDestination, signedOutHandOff } from "../lib/auth-flow";
import { lazyPage } from "../lib/lazy-chunk";

// Module pages are lazy-loaded so a disabled module's bundle is never fetched
// (zero-footprint): `RouteGate` renders its unavailable state when the `feature` is off.
const AuthCallbackPage = lazyPage(
  () => import("../modules/oidc/pages/auth-callback"),
  "AuthCallbackPage",
);
const WelcomePage = lazyPage(() => import("../pages/welcome"), "WelcomePage");
const OnboardingCreateStep = lazyPage(
  () => import("../pages/onboarding/create-step"),
  "OnboardingCreateStep",
);
const OnboardingWaitingStep = lazyPage(
  () => import("../pages/onboarding/waiting-step"),
  "OnboardingWaitingStep",
);

/** A lazy page of the shell (welcome, an onboarding step): its form's shape while its code loads. */
function LazyPage({ children }: { children: ReactNode }) {
  return <Suspense fallback={<HeadingFormSkeleton />}>{children}</Suspense>;
}

/** The screens that name no organization, in the order of the onboarding. */
const ORG_LESS_PAGES = [
  ["/welcome", WelcomePage],
  ["/onboarding/waiting", OnboardingWaitingStep],
  ["/onboarding/create", OnboardingCreateStep],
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
const authCallbackRoute = () => (
  <Route
    key="auth-callback"
    path="/auth/callback"
    element={
      <LazyPage>
        <AuthCallbackPage />
      </LazyPage>
    }
  />
);

function AuthLoginReturnToBridge() {
  const [params] = useSearchParams();
  const from = sanitizeReturnTo(params.get("returnTo"));
  return <Navigate to="/login" replace state={from ? { from } : undefined} />;
}

function SignedOutFallback() {
  const onPurpose = useStore(authStore, (s) => s.signedOutOnPurpose);
  const { to, from } = signedOutHandOff(useLocation(), onPurpose);
  return <Navigate to={to} replace state={from ? { from } : undefined} />;
}

/** Signed in on the native form: the session lands the reader here, on the address they asked for. */
function SignedInLoginRedirect() {
  const { state } = useLocation();
  return <Navigate to={signedInLoginDestination(state)} replace />;
}

/** A pending unattended-install token funnels every unauthenticated route into `/claim`; the redeem route owns its own gate server-side. */
export const claimRoutes = (
  <Route id={SHELL_ROUTE_ID.instance} element={<InstanceShell />}>
    <Route path="/claim" element={<ClaimPage />} />
    <Route path="*" element={<Navigate to="/claim" replace />} />
  </Route>
);

/** Honoured whoever is signed in, before every other table: the link's account replaces the session. */
export const magicLinkConfirmRoutes = (
  <Route id={SHELL_ROUTE_ID.instance} element={<InstanceShell />}>
    <Route path="/magic-link/confirm" element={<MagicLinkConfirmPage />} />
  </Route>
);

/** Signed in with an address not verified yet (SMTP): every address is the e-mail check. */
export const verifyEmailRoutes = (
  <Route id={SHELL_ROUTE_ID.instance} element={<InstanceShell />}>
    <Route path="*" element={<VerifyEmailPage />} />
  </Route>
);

/** The signed-out tree; `oidc` mounts the hosted-auth callback. */
export function signedOutRoutes(oidc: boolean) {
  return (
    <Route id={SHELL_ROUTE_ID.instance} element={<InstanceShell />}>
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
      {/* Server-rendered flows (device-flow `/activate`) land here with `?returnTo=`; the bridge
          moves it into `state.from` for `LoginPage`. */}
      <Route path="/auth/login" element={<AuthLoginReturnToBridge />} />
      {oidc && authCallbackRoute()}
      {/* `/verify-email` is deliberately NOT gated: in OIDC + SMTP mode the server-rendered
          register flow routes unauthenticated visitors here (see verify-email.tsx). */}
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      {/* `/invite/:token` is NOT wrapped: it drives `useHostedAuthRedirect` itself (invite-accept.tsx). */}
      <Route path="/invite/:token" element={<InviteAcceptPage />} />
      <Route path="*" element={<SignedOutFallback />} />
    </Route>
  );
}

/**
 * The signed-in tree's Instance table: the addresses that name no organization, `/` (which opens
 * one) and any address no table declares, said inside the shell.
 */
export function signedInInstanceRoutes(oidc: boolean) {
  return (
    <Route id={SHELL_ROUTE_ID.instance} element={<InstanceShell />}>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<SignedInLoginRedirect />} />
      <Route path="/register" element={<Navigate to="/" replace />} />
      {oidc && authCallbackRoute()}
      <Route path="/invite/:token" element={<InviteAcceptPage />} />
      {ORG_LESS_PAGES.map(([path, Page]) => (
        <Route
          key={path}
          path={path}
          element={
            <LazyPage>
              <Page />
            </LazyPage>
          }
        />
      ))}
      <Route path="*" element={<NotFoundPage />} />
    </Route>
  );
}
