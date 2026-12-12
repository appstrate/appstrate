// SPDX-License-Identifier: Apache-2.0

/**
 * Register page — the built-in email/password form (OSS mode).
 *
 * In OIDC mode this component never renders: `HostedAuthGate` (wired in
 * `app.tsx`) redirects to the hosted register page before it mounts.
 */

import { useTranslation } from "react-i18next";
import { RegisterForm } from "../components/register-form";
import { ShellPageHeading } from "../components/shell-page-heading";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";

export function RegisterPage() {
  const { t } = useTranslation("settings");
  usePageBreadcrumb([{ label: t("login.signup") }]);
  return (
    <>
      <ShellPageHeading title={t("login.signup")} />
      <RegisterForm />
    </>
  );
}
