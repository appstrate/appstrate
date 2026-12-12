// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import { useState, useEffect } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { ShellPageHeading } from "../components/shell-page-heading";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { FieldError } from "@appstrate/ui/components/field";
import { ApiError, client, type paths } from "../api/client";
import { useAuth } from "../hooks/use-auth";
import { useAcceptInvitation } from "../hooks/use-invitations";
import { useHostedAuthRedirect, isHostedAuthEnabled } from "../hooks/use-hosted-auth-redirect";
import { HeadingFormSkeleton } from "../components/loading-skeletons";
import { AuthLink } from "../components/auth-message";
import { RegisterForm } from "../components/register-form";
import { LoginForm } from "../components/login-form";
import { roleI18nKey } from "../hooks/use-permissions";
import { hasVerificationLinkError } from "../lib/auth-errors";

/** Spec response of GET /invite/{token}/info (all fields required, role is an org-role enum). */
type InviteInfo =
  paths["/invite/{token}/info"]["get"]["responses"]["200"]["content"]["application/json"];

/** Map an invitation ApiError code to a translation key, falling back to `fallback`. */
function inviteErrorKey(code: string | null, fallback: string): string {
  switch (code) {
    case "invitation_expired":
      return "invite.expired";
    case "invitation_accepted":
      return "invite.alreadyAccepted";
    case "invitation_cancelled":
      return "invite.cancelled";
    case "invitation_declined":
      return "invite.declined";
    default:
      return fallback;
  }
}

/**
 * Invitation acceptance (`/invite/:token`): loader, then authentication
 * delegator, then an explicit accept.
 *
 * Authentication is delegated to the platform-standard path so an invited user
 * is created like any other: OIDC redirects with the invite as `redirectTo` and
 * the email as `login_hint`; OSS shows the built-in forms with the email pinned.
 * Acceptance is always one explicit, session-bound POST ("Rejoindre {org}"),
 * the consent + email-mismatch chokepoint.
 */
export function InviteAcceptPage() {
  const { t } = useTranslation(["settings", "common"]);
  usePageBreadcrumb([{ label: t("invite.title") }]);
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const acceptInvitation = useAcceptInvitation();
  // The verification link of a signup from this page lands back here (`?error=` on failure).
  const verificationLinkFailed = hasVerificationLinkError(useLocation().search);

  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [mode, setMode] = useState<"register" | "login">("register");

  const oidc = isHostedAuthEnabled();

  useEffect(() => {
    if (!token) return;
    client
      .GET("/invite/{token}/info", { params: { path: { token } } })
      .then(({ data }) => {
        // Non-2xx throws via the client middleware, so `data` is defined here.
        setInfo(data!);
        setMode(data!.is_new_user ? "register" : "login");
        setLoading(false);
      })
      .catch((err: unknown) => {
        const code = err instanceof ApiError ? err.code : null;
        setServerError(t(inviteErrorKey(code, "invite.invalid")));
        setLoading(false);
      });
  }, [token, t]);

  // OIDC delegation: unlike routes wrapped by `HostedAuthGate`, the starter and
  // login-hint depend on async data, so the hook is driven directly. Acceptance
  // happens on return, in the authed branch.
  useHostedAuthRedirect({
    enabled: !!info && !user && !!token,
    starter: info?.is_new_user ? "signup" : "login",
    redirectTo: token ? `/invite/${token}` : undefined,
    loginHint: info?.email,
    onError: () => setServerError(t("invite.error")),
  });

  if (loading) {
    return <HeadingFormSkeleton />;
  }

  if (serverError && !info) {
    return (
      <div className="flex flex-col gap-6">
        <FieldError className="text-center">{serverError}</FieldError>
        <Button className="w-full" onClick={() => navigate("/")}>
          {t("invite.goHome")}
        </Button>
      </div>
    );
  }

  if (!info) return null;

  const inviteBanner = (
    <div className="flex flex-col gap-4">
      <ShellPageHeading
        title={t("invite.title")}
        description={t("invite.description", {
          inviter: info.inviter_name,
          org: info.org_name,
        })}
      />
      <div className="bg-muted/40 rounded-lg border p-4">
        <div className="text-muted-foreground text-xs">{t("login.email")}</div>
        <div className="text-sm font-medium">{info.email}</div>
        <div className="text-muted-foreground mt-2 text-xs">{t("roles.colRole")}</div>
        <div className="text-sm font-medium">{t(roleI18nKey(info.role))}</div>
      </div>
    </div>
  );

  // Authenticated: the explicit accept step (consent + email-mismatch guard).
  if (user) {
    const emailMatches = user.email.toLowerCase() === info.email.toLowerCase();

    if (!emailMatches) {
      return (
        <div className="flex flex-col gap-6">
          {inviteBanner}
          <FieldError className="text-center">
            {t("invite.emailMismatch", {
              userEmail: user.email,
              inviteEmail: info.email,
            })}
          </FieldError>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => void logout(token ? `/invite/${token}` : undefined)}
          >
            {t("invite.logoutAndRetry")}
          </Button>
        </div>
      );
    }

    const handleAcceptAuthenticated = async () => {
      setAccepting(true);
      setServerError(null);
      try {
        await acceptInvitation(token ?? "");
      } catch (err) {
        const code = err instanceof ApiError ? err.code : null;
        setServerError(t(inviteErrorKey(code, "invite.error")));
        setAccepting(false);
      }
    };

    return (
      <div className="flex flex-col gap-6">
        {inviteBanner}
        <FieldError>{serverError}</FieldError>
        <PendingButton className="w-full" onClick={handleAcceptAuthenticated} pending={accepting}>
          {t("invite.joinOrg", { org: info.org_name })}
        </PendingButton>
      </div>
    );
  }

  // Unauthenticated + OIDC: the effect above is redirecting; spinner unless it failed.
  if (oidc) {
    if (serverError) {
      return (
        <div className="flex flex-col gap-6">
          {inviteBanner}
          <FieldError className="text-center">{serverError}</FieldError>
          <Button className="w-full" onClick={() => navigate("/")}>
            {t("invite.goHome")}
          </Button>
        </div>
      );
    }
    return <HeadingFormSkeleton />;
  }

  // Unauthenticated + OSS: standard signup/login, email pinned; on success this
  // re-renders into the authenticated branch above.
  const switchToLogin = (
    <span className="text-muted-foreground text-center text-sm">
      {t("invite.hasAccount")}{" "}
      <AuthLink
        onClick={() => {
          setServerError(null);
          setMode("login");
        }}
      >
        {t("login.login")}
      </AuthLink>
    </span>
  );

  const switchToRegister = (
    <span className="text-muted-foreground text-center text-sm">
      {t("login.noAccount")}{" "}
      <AuthLink
        onClick={() => {
          setServerError(null);
          setMode("register");
        }}
      >
        {t("login.signup")}
      </AuthLink>
    </span>
  );

  return (
    <div className="flex flex-col gap-6">
      {inviteBanner}
      {verificationLinkFailed && <FieldError>{t("account.verificationLinkExpired")}</FieldError>}
      <FieldError>{serverError}</FieldError>
      {mode === "register" ? (
        <RegisterForm
          fixedEmail={info.email}
          header={null}
          footer={null}
          switchAuthSlot={switchToLogin}
          socialCallbackURL={`/invite/${token}`}
          redirectAfterSignup={`/invite/${token}`}
        />
      ) : (
        <LoginForm
          fixedEmail={info.email}
          header={null}
          footer={null}
          switchAuthSlot={switchToRegister}
          callbackURL={`/invite/${token}`}
        />
      )}
    </div>
  );
}
