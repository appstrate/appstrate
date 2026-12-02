// SPDX-License-Identifier: Apache-2.0

import { Card } from "@appstrate/ui/components/card";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Mail } from "lucide-react";
import { useAppForm } from "../../hooks/use-app-form";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ConfirmModal } from "../../components/confirm-modal";
import { Input } from "@appstrate/ui/components/input";
import { FieldError } from "@appstrate/ui/components/field";
import { FormItem } from "@/components/app-ui/form-item";
import { useAuth } from "../../hooks/use-auth";
import { useAppConfig } from "../../hooks/use-app-config";
import { useSocialAuthError } from "../../hooks/use-social-auth-error";
import { client } from "../../api/client";
import { GoogleIcon, GitHubIcon } from "../../components/icons";
import { NewPasswordFields } from "../../components/auth-fields";
import { ReauthModal } from "../../components/reauth-modal";
import { SessionNotFreshError } from "../../lib/auth-errors";
import { availableReauthMethods } from "../../lib/reauth-methods";
import { socialErrorCallbackURL } from "../../lib/social-auth-error";
import { errorMessage, toastError } from "../../lib/mutation-error";
import { ApiError } from "../../api/errors";
import { SettingsSkeleton } from "../../components/loading-skeletons";
import { ErrorState } from "../../components/page-states";

// Shape as `listAccounts()` returns it. `id` is Better Auth's `account` row
// primary key — the value `unlinkAccount()` takes. `accountId` is the id AT
// THE PROVIDER and is display-only here.
type LinkedAccount = { id: string; providerId: string; accountId: string };

function LinkedAccountsSection({
  accounts,
  refetch,
}: {
  accounts: LinkedAccount[] | undefined;
  refetch: () => Promise<unknown>;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { features } = useAppConfig();
  const { linkSocial, unlinkAccount } = useAuth();
  const location = useLocation();
  // A refused link, or a refused social re-login of the step-up modal, comes back to this page.
  const socialError = useSocialAuthError("preferences.socialFailed");
  const [unlinking, setUnlinking] = useState<string | false>(false);
  const [linking, setLinking] = useState<string | false>(false);
  // Account row id (`LinkedAccount["id"]`) awaiting a step-up re-login, not a
  // provider id — it is fed straight back to `unlinkAccount()` on retry.
  const [pendingUnlink, setPendingUnlink] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState<{
    accountId: string;
    providerId: string;
    name: string;
  } | null>(null);

  const unlink = async (accountId: string, providerId: string) => {
    setUnlinking(providerId);
    try {
      await unlinkAccount(accountId);
      await refetch();
    } catch (err: unknown) {
      if (err instanceof SessionNotFreshError) {
        // Session too old for a sensitive action — walk the user
        // through a step-up re-login, then retry the unlink.
        setPendingUnlink(accountId);
      } else {
        // Surface the failure: swallowed, the button just stops spinning.
        toastError(err);
      }
    } finally {
      setUnlinking(false);
    }
  };

  if (!features.googleAuth && !features.githubAuth) return null;

  const googleAccount = accounts?.find((a) => a.providerId === "google");
  const githubAccount = accounts?.find((a) => a.providerId === "github");
  const credentialAccount = accounts?.find((a) => a.providerId === "credential");
  const totalAccounts = accounts?.length ?? 0;
  const canUnlink = totalAccounts > 1;

  const socialProviders = [
    ...(features.googleAuth
      ? [
          {
            id: "google" as const,
            name: "Google",
            icon: GoogleIcon,
            account: googleAccount,
            linkKey: "preferences.linkGoogle" as const,
          },
        ]
      : []),
    ...(features.githubAuth
      ? [
          {
            id: "github" as const,
            name: "GitHub",
            icon: GitHubIcon,
            account: githubAccount,
            linkKey: "preferences.linkGithub" as const,
          },
        ]
      : []),
  ];

  return (
    <div className="mb-6">
      <div className="text-muted-foreground mb-4 text-sm font-medium">
        {t("preferences.linkedAccounts")}
      </div>
      <p className="text-muted-foreground mb-4 text-sm">
        {t("preferences.linkedAccountsDescription")}
      </p>
      {socialError && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{socialError}</AlertDescription>
        </Alert>
      )}
      {accounts === undefined ? (
        <SettingsSkeleton rows={2} />
      ) : (
        <div className="flex flex-col gap-3">
          {credentialAccount && (
            <Card className="flex items-center justify-between p-4">
              <div className="flex items-center gap-3">
                <div className="bg-muted flex size-8 items-center justify-center rounded-full">
                  <Mail size={16} />
                </div>
                <span className="text-sm font-medium">{t("preferences.emailPassword")}</span>
              </div>
              <span className="text-muted-foreground text-xs">
                {t("preferences.linkedVia", { provider: "Email" })}
              </span>
            </Card>
          )}
          {socialProviders.map((provider) => {
            const Icon = provider.icon;
            // Bound to a local so the narrowing survives into the click handlers.
            const account = provider.account;
            return account ? (
              <Card key={provider.id} className="flex items-center justify-between p-4">
                <div className="flex items-center gap-3">
                  <Icon className="size-5" />
                  <div>
                    <span className="text-sm font-medium">{provider.name}</span>
                    <div className="text-muted-foreground text-xs">{account.accountId}</div>
                  </div>
                </div>
                <PendingButton
                  variant="ghost"
                  size="sm"
                  pending={unlinking === provider.id}
                  disabled={!canUnlink}
                  title={!canUnlink ? t("preferences.cannotUnlinkLast") : undefined}
                  onClick={() =>
                    setConfirmUnlink({
                      accountId: account.id,
                      providerId: provider.id,
                      name: provider.name,
                    })
                  }
                >
                  {t("preferences.unlinkGoogle")}
                </PendingButton>
              </Card>
            ) : (
              <Card
                key={provider.id}
                className="flex items-center justify-between border-dashed p-4"
              >
                <div className="flex items-center gap-3">
                  <Icon className="size-5" />
                  <span className="text-muted-foreground text-sm font-medium">{provider.name}</span>
                </div>
                <PendingButton
                  variant="outline"
                  size="sm"
                  pending={linking === provider.id}
                  onClick={async () => {
                    setLinking(provider.id);
                    try {
                      await linkSocial(
                        provider.id,
                        socialErrorCallbackURL(location.pathname, location.search),
                      );
                    } finally {
                      setLinking(false);
                    }
                  }}
                >
                  {t(provider.linkKey)}
                </PendingButton>
              </Card>
            );
          })}
        </div>
      )}
      <ConfirmModal
        open={confirmUnlink !== null}
        onClose={() => setConfirmUnlink(null)}
        title={t("preferences.unlinkConfirmTitle", { provider: confirmUnlink?.name ?? "" })}
        description={t("preferences.unlinkConfirm", { provider: confirmUnlink?.name ?? "" })}
        confirmLabel={t("preferences.unlinkGoogle")}
        isPending={unlinking !== false}
        onConfirm={() => {
          if (!confirmUnlink) return;
          const { accountId, providerId } = confirmUnlink;
          setConfirmUnlink(null);
          void unlink(accountId, providerId);
        }}
      />
      <ReauthModal
        open={pendingUnlink !== null}
        methods={availableReauthMethods(accounts, features)}
        onReauthenticated={async () => {
          try {
            await unlinkAccount(pendingUnlink!);
            await refetch();
          } catch (err: unknown) {
            // The retry can still fail (last account, unlinked in another tab).
            toastError(err);
            setPendingUnlink(null);
          }
        }}
        onClose={() => setPendingUnlink(null)}
      />
    </div>
  );
}

interface PasswordFormData {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

function PasswordChangeForm() {
  const { t } = useTranslation(["settings", "common"]);
  const { updatePassword } = useAuth();
  const [success, setSuccess] = useState("");

  const form = useAppForm<PasswordFormData>({
    defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
  });
  const {
    register,
    handleSubmit,
    setError,
    reset,
    showError,
    formState: { errors, isSubmitting },
  } = form;

  const onSubmit = async (data: PasswordFormData) => {
    setSuccess("");
    try {
      await updatePassword(data.currentPassword, data.newPassword);
      setSuccess(t("preferences.passwordChanged"));
      reset();
    } catch (err: unknown) {
      // The new password is written: the form's "current password" no longer is.
      if (err instanceof ApiError && err.code === "credential_change_revocation_failed") reset();
      setError("root", {
        message: errorMessage(err),
      });
    }
  };

  return (
    <Card className="mb-4 p-5">
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4 py-1">
        <FormItem
          id="current-password"
          label={t("preferences.currentPassword")}
          error={showError("currentPassword") ? errors.currentPassword?.message : undefined}
        >
          <Input
            type="password"
            {...register("currentPassword", {
              required: t("validation.required", { ns: "common" }),
            })}
            autoComplete="current-password"
          />
        </FormItem>
        <NewPasswordFields form={form} />
        {errors.root && <FieldError>{errors.root.message}</FieldError>}
        {success && <div className="text-success text-sm">{success}</div>}
        <PendingButton type="submit" className="self-start" pending={isSubmitting}>
          {t("preferences.changePassword")}
        </PendingButton>
      </form>
    </Card>
  );
}

interface SetPasswordFormData {
  newPassword: string;
  confirmPassword: string;
}

// Shown instead of PasswordChangeForm when the account has no `credential`
// account (social sign-in only) — Better Auth's changePassword requires the
// current password, which such accounts don't have. Submits to the platform's
// set-password endpoint, which creates the credential account.
function PasswordSetForm({ onPasswordSet }: { onPasswordSet: () => Promise<unknown> }) {
  const { t } = useTranslation(["settings", "common"]);
  const { features } = useAppConfig();
  const { user, requestPasswordReset } = useAuth();
  const [resetEmailState, setResetEmailState] = useState<"idle" | "sending" | "sent">("idle");

  const form = useAppForm<SetPasswordFormData>({
    defaultValues: { newPassword: "", confirmPassword: "" },
  });
  const {
    handleSubmit,
    setError,
    reset,
    formState: { errors, isSubmitting },
  } = form;

  const onSubmit = async (data: SetPasswordFormData) => {
    try {
      await client.POST("/api/profile/password", {
        body: { newPassword: data.newPassword },
      });
      // Toast, not inline state: the refetch below swaps this form for
      // PasswordChangeForm, so any inline message would unmount with it.
      toast.success(t("preferences.passwordSet"));
      reset();
      await onPasswordSet();
    } catch (err: unknown) {
      setError("root", {
        message: errorMessage(err),
      });
    }
  };

  const sendResetEmail = async () => {
    if (!user?.email) return;
    setResetEmailState("sending");
    try {
      await requestPasswordReset(user.email);
      setResetEmailState("sent");
    } catch {
      setResetEmailState("idle");
    }
  };

  return (
    <Card className="mb-4 p-5">
      <p className="text-muted-foreground mb-4 text-sm">
        {t("preferences.setPasswordDescription")}
      </p>
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4 py-1">
        <NewPasswordFields form={form} />
        {errors.root && <FieldError>{errors.root.message}</FieldError>}
        <PendingButton type="submit" className="self-start" pending={isSubmitting}>
          {t("preferences.setPassword")}
        </PendingButton>
      </form>
      {features.smtp && (
        <div className="border-border mt-4 border-t pt-4">
          {resetEmailState === "sent" ? (
            <div className="text-success text-sm">{t("preferences.resetEmailSent")}</div>
          ) : (
            <PendingButton
              type="button"
              variant="ghost"
              size="sm"
              pending={resetEmailState === "sending"}
              onClick={sendResetEmail}
            >
              {t("preferences.sendResetEmail")}
            </PendingButton>
          )}
        </div>
      )}
    </Card>
  );
}

export function PreferencesSecurityPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { listLinkedAccounts } = useAuth();

  const {
    data: accounts,
    refetch,
    error: accountsError,
  } = useQuery({
    // Better Auth's own endpoint, absent from the OpenAPI spec: a named key, user-level.
    queryKey: ["linked-accounts"],
    queryFn: () => listLinkedAccounts(),
  });

  // Undefined while loading — don't render either password form until we know
  // whether a credential account exists.
  const hasCredential = accounts?.some((a) => a.providerId === "credential");

  return (
    <>
      {accountsError ? (
        <ErrorState error={accountsError} />
      ) : (
        <LinkedAccountsSection accounts={accounts} refetch={refetch} />
      )}
      {accountsError ? null : accounts === undefined ? (
        <SettingsSkeleton rows={2} />
      ) : (
        <>
          <div className="text-muted-foreground mb-4 text-sm font-medium">
            {t(hasCredential ? "preferences.changePassword" : "preferences.setPassword")}
          </div>
          {hasCredential ? <PasswordChangeForm /> : <PasswordSetForm onPasswordSet={refetch} />}
        </>
      )}
    </>
  );
}
