// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-refresh/only-export-components -- a route table: the few local elements are route-only, never hot-reloaded on their own */

/**
 * The Instance frame's route tables: what the instance asks before (or instead of) an organization
 * — signing in, claiming, accepting an invitation, the welcome and the onboarding. Signed out and
 * signed in draw different trees, so there is one table per state; `App` picks it.
 *
 * The onboarding is the one part that spans two address shapes. The steps that run with no
 * organization (`/onboarding/create`, `/onboarding/waiting`, `/welcome`) name none. Every step that
 * configures the organization just created names it, `/o/<org>/onboarding/<step>`: the address
 * carries the scope (request headers, `OrgScopeGate`) while the page draws in the Instance frame,
 * never in the Organization or Work frames (`onboardingOrgRoutes` mounts under `/o/:org`, beside
 * `organizationRoutes`, and its static paths outrank the frame's `/o/:org/*` not-found).
 */

import { Suspense, type ReactNode } from "react";
import { Navigate, Route, useLocation, useSearchParams } from "react-router-dom";
import { useStore } from "zustand";
import { authStore } from "../stores/auth-store";
import { BootScreen } from "../components/boot-screen";
import { HostedAuthGate } from "../components/hosted-auth-gate";
import { InviteAcceptPage } from "../pages/invite-accept";
import { LoginPage } from "../pages/login";
import { RegisterPage } from "../pages/register";
import { ClaimPage } from "../pages/claim";
import { VerifyEmailPage } from "../pages/verify-email";
import { ForgotPasswordPage } from "../pages/forgot-password";
import { ResetPasswordPage } from "../pages/reset-password";
import { MagicLinkPage } from "../pages/magic-link";
import { sanitizeReturnTo, signedInLoginDestination, signedOutHandOff } from "../lib/auth-flow";
import { lazyPage } from "../lib/lazy-chunk";
import type { OnboardingStep } from "../lib/addresses";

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
const OnboardingPlanStep = lazyPage(
  () => import("../pages/onboarding/plan-step"),
  "OnboardingPlanStep",
);
const OnboardingModelStep = lazyPage(
  () => import("../pages/onboarding/model-step"),
  "OnboardingModelStep",
);
const OnboardingMembersStep = lazyPage(
  () => import("../pages/onboarding/members-step"),
  "OnboardingMembersStep",
);
const OnboardingDoneStep = lazyPage(
  () => import("../pages/onboarding/done-step"),
  "OnboardingDoneStep",
);
const OnboardingWaitingStep = lazyPage(
  () => import("../pages/onboarding/waiting-step"),
  "OnboardingWaitingStep",
);

/** A lazy screen outside the shell (welcome, onboarding): it waits like the boot does. */
function PreShellRoute({ children }: { children: ReactNode }) {
  return <Suspense fallback={<BootScreen />}>{children}</Suspense>;
}

/** The screens that name no organization, in the order of the onboarding. */
const ORG_LESS_PAGES = [
  ["/welcome", WelcomePage],
  ["/onboarding/waiting", OnboardingWaitingStep],
  ["/onboarding/create", OnboardingCreateStep],
] as const;

/** The steps that configure the organization just created: keyed by the grammar's `ONBOARDING_STEPS`. */
const ONBOARDING_ORG_PAGES: Record<OnboardingStep, typeof OnboardingPlanStep> = {
  plan: OnboardingPlanStep,
  model: OnboardingModelStep,
  members: OnboardingMembersStep,
  done: OnboardingDoneStep,
};

/**
 * `/o/:org/onboarding/<step>`: render inside the organization scope gate (`/o/:org`), beside the
 * Organization frame's routes and not within them.
 */
export const onboardingOrgRoutes = (Object.keys(ONBOARDING_ORG_PAGES) as OnboardingStep[]).map(
  (step) => {
    const Page = ONBOARDING_ORG_PAGES[step];
    return (
      <Route
        key={step}
        path={`/o/:org/onboarding/${step}`}
        element={
          <PreShellRoute>
            <Page />
          </PreShellRoute>
        }
      />
    );
  },
);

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
      <PreShellRoute>
        <AuthCallbackPage />
      </PreShellRoute>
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
export const claimRoutes = [
  <Route key="claim" path="/claim" element={<ClaimPage />} />,
  <Route key="fallback" path="*" element={<Navigate to="/claim" replace />} />,
];

/** The signed-out tree; `oidc` mounts the hosted-auth callback. */
export function signedOutRoutes(oidc: boolean) {
  return [
    ...AUTH_GATE_PAGES.map(([path, Page, starter]) => (
      <Route
        key={path}
        path={path}
        element={
          <HostedAuthGate starter={starter}>
            <Page />
          </HostedAuthGate>
        }
      />
    )),
    // Server-rendered flows (device-flow `/activate`) land here with `?returnTo=`;
    // the bridge moves it into `state.from` for `LoginPage`.
    <Route key="auth-login" path="/auth/login" element={<AuthLoginReturnToBridge />} />,
    oidc ? authCallbackRoute() : null,
    // `/verify-email` is deliberately NOT gated: in OIDC + SMTP mode the server-rendered
    // register flow routes unauthenticated visitors here (see verify-email.tsx).
    <Route key="verify-email" path="/verify-email" element={<VerifyEmailPage />} />,
    // `/invite/:token` is NOT wrapped: it drives `useHostedAuthRedirect` itself (invite-accept.tsx).
    <Route key="invite" path="/invite/:token" element={<InviteAcceptPage />} />,
    <Route key="fallback" path="*" element={<SignedOutFallback />} />,
  ];
}

/** The signed-in tree's Instance routes, those that name no organization. */
export function signedInInstanceRoutes(oidc: boolean) {
  return [
    <Route key="login" path="/login" element={<SignedInLoginRedirect />} />,
    <Route key="register" path="/register" element={<Navigate to="/" replace />} />,
    oidc ? authCallbackRoute() : null,
    <Route key="invite" path="/invite/:token" element={<InviteAcceptPage />} />,
    ...ORG_LESS_PAGES.map(([path, Page]) => (
      <Route
        key={path}
        path={path}
        element={
          <PreShellRoute>
            <Page />
          </PreShellRoute>
        }
      />
    )),
  ];
}
