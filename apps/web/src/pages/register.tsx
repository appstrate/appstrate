// SPDX-License-Identifier: Apache-2.0

/**
 * Register page — the built-in email/password form (OSS mode).
 *
 * In OIDC mode this component never renders: `HostedAuthGate` (wired in
 * `routes/instance.tsx`) redirects to the hosted register page before it mounts.
 */

import { useTranslation } from "react-i18next";
import { RegisterForm } from "../components/register-form";
import { ShellPageHeading } from "../components/shell-page-heading";
import { useBreadcrumb } from "../stores/breadcrumb-store";

export function RegisterPage() {
  const { t } = useTranslation("settings");
  useBreadcrumb([{ label: t("login.signup") }]);
  return (
    <>
      <ShellPageHeading title={t("login.signup")} />
      <RegisterForm />
    </>
  );
}
