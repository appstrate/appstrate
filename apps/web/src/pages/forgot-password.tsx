// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { ShellPageHeading } from "../components/shell-page-heading";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";
import { useTranslation } from "react-i18next";
import { Mail } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { FieldError } from "@appstrate/ui/components/field";
import { FormItem } from "@/components/app-ui/form-item";
import { AuthLink, AuthMessage } from "../components/auth-message";
import { useAuth } from "../hooks/use-auth";

export function ForgotPasswordPage() {
  const { t } = useTranslation(["settings", "common"]);
  usePageBreadcrumb([{ label: t("forgotPassword.title") }]);
  const { requestPasswordReset } = useAuth();
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"form" | "submitting" | "sent">("form");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setState("submitting");
    setError(null);
    try {
      await requestPasswordReset(email.trim());
      setState("sent");
    } catch {
      setError(t("magicLink.error"));
      setState("form");
    }
  };

  if (state === "sent") {
    return (
      <AuthMessage
        icon={Mail}
        title={t("magicLink.sentTitle")}
        description={t("forgotPassword.sentDescription")}
        backTo="/login"
        backLabel={t("magicLink.backToLogin")}
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <ShellPageHeading
        title={t("forgotPassword.title")}
        description={t("forgotPassword.description")}
      />
      <form onSubmit={handleSubmit} className="mx-auto flex w-full max-w-sm flex-col gap-4">
        <FormItem id="email" label={t("login.email")}>
          <Input
            type="email"
            placeholder="email@example.com"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </FormItem>
        <FieldError>{error}</FieldError>
        <Button type="submit" className="w-full" disabled={state === "submitting"}>
          {state === "submitting" ? t("loading") : t("forgotPassword.submit")}
        </Button>
      </form>
      <AuthLink to="/login" className="text-center">
        {t("magicLink.backToLogin")}
      </AuthLink>
    </div>
  );
}
