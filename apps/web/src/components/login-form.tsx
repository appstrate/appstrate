// SPDX-License-Identifier: Apache-2.0

import { type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useAppForm } from "../hooks/use-app-form";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { FieldError } from "@appstrate/ui/components/field";
import { useTheme } from "../stores/theme-store";
import { useAuth } from "../hooks/use-auth";
import { useAppConfig } from "../hooks/use-app-config";
import { Mail } from "lucide-react";
import { SocialSignInButton } from "./social-sign-in-button";
import { SocialAuthErrorAlert } from "./social-auth-error-alert";
import { useSocialAuthError } from "../hooks/use-social-auth-error";
import { enabledSocialProviders } from "../lib/social-providers";
import { EmailField, PasswordField } from "./auth-fields";
import { AuthLink } from "./auth-message";
import { LegalFooter } from "./legal-footer";
import { EmailNotVerifiedError } from "../lib/auth-errors";
import { errorMessage } from "../lib/mutation-error";

type LoginFormData = {
  email: string;
  password: string;
};

interface LoginFormProps extends React.ComponentPropsWithoutRef<"div"> {
  fixedEmail?: string;
  header?: ReactNode | null;
  footer?: ReactNode | null;
  switchAuthSlot?: ReactNode;
  /** Where a social sign-in, or the verification link of an unverified account, lands. */
  callbackURL?: string;
}

export function LoginForm({
  className,
  fixedEmail,
  header,
  footer,
  switchAuthSlot,
  callbackURL,
  ...props
}: LoginFormProps) {
  const { t } = useTranslation(["settings", "common"]);
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const { login } = useAuth();
  const { features } = useAppConfig();

  const {
    register,
    handleSubmit,
    setError,
    showError,
    getValues,
    formState: { errors, isSubmitting },
  } = useAppForm<LoginFormData>({
    defaultValues: { email: fixedEmail ?? "", password: "" },
  });

  const socialRefusal = useSocialAuthError("login.socialFailed");

  const onSubmit = async (data: LoginFormData) => {
    // A new attempt: an earlier social refusal no longer describes it.
    socialRefusal.dismiss();
    const email = fixedEmail ?? data.email;
    try {
      await login(email, data.password, callbackURL);
    } catch (err) {
      if (err instanceof EmailNotVerifiedError) {
        navigate("/verify-email", { state: { email, callbackURL } });
        return;
      }
      setError("root", { message: errorMessage(err) });
    }
  };

  const defaultHeader = (
    <div className="flex flex-col items-center gap-2">
      <Link to="/" className="flex flex-col items-center gap-2 font-medium">
        <img
          src={resolvedTheme === "dark" ? "/logo-dark.svg" : "/logo-light.svg"}
          alt="Appstrate"
          className="h-11"
        />
      </Link>
      <div className="text-muted-foreground text-center text-sm">
        {switchAuthSlot ??
          (features.signupDisabled ? (
            // Closed-mode self-host — no public registration.
            // Existing accounts and invitees still sign in normally above.
            <span>{t("login.signupDisabled")}</span>
          ) : (
            <>
              {t("login.noAccount")} <AuthLink to="/register">{t("login.signup")}</AuthLink>
            </>
          ))}
      </div>
    </div>
  );

  const defaultFooter = <LegalFooter />;

  const resolvedHeader = header === undefined ? defaultHeader : header;
  const resolvedFooter = footer === undefined ? defaultFooter : footer;

  const socialProviders = enabledSocialProviders(features);
  const hasSocialAuth = socialProviders.length > 0 || features.smtp;

  return (
    <div className={cn("flex flex-col gap-6", className)} {...props}>
      {resolvedHeader}
      {header === null && switchAuthSlot && <div className="text-center">{switchAuthSlot}</div>}
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-6">
        <div className="flex flex-col gap-4">
          <EmailField
            register={register}
            name="email"
            label={t("login.email")}
            invalid={showError("email")}
            error={errors.email?.message}
            fixedValue={fixedEmail}
          />
          <PasswordField
            register={register}
            name="password"
            label={t("common:claim.passwordLabel")}
            invalid={showError("password")}
            error={errors.password?.message}
            autoComplete="current-password"
            labelAction={
              features.smtp && (
                <Link
                  to="/forgot-password"
                  className="text-muted-foreground hover:text-primary text-xs underline-offset-4 hover:underline"
                >
                  {t("login.forgotPassword")}
                </Link>
              )
            }
          />
          {errors.root && <FieldError>{errors.root.message}</FieldError>}
        </div>
        <PendingButton size="lg" className="w-full" type="submit" pending={isSubmitting}>
          {t("login.login")}
        </PendingButton>
        {hasSocialAuth && (
          <>
            <div className="after:border-border relative text-center text-sm after:absolute after:inset-0 after:top-1/2 after:z-0 after:flex after:items-center after:border-t">
              <span className="bg-background text-muted-foreground relative z-10 px-2">
                {t("login.or")}
              </span>
            </div>
            <div className="flex flex-col gap-2">
              <SocialAuthErrorAlert refusal={socialRefusal} size="sm" />
              {socialProviders.map((provider) => (
                <SocialSignInButton
                  key={provider.id}
                  provider={provider.id}
                  callbackURL={callbackURL}
                />
              ))}
              {features.smtp && (
                <Button
                  variant="outline"
                  className="text-foreground w-full"
                  type="button"
                  onClick={() => navigate("/magic-link", { state: { email: getValues("email") } })}
                >
                  <Mail />
                  {t("login.magicLink")}
                </Button>
              )}
            </div>
          </>
        )}
      </form>
      {resolvedFooter}
    </div>
  );
}
