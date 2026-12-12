// SPDX-License-Identifier: Apache-2.0

/** Built-in email/password login (OSS mode); in OIDC mode `HostedAuthGate` redirects before this mounts. */

import { useTranslation } from "react-i18next";
import { LoginForm } from "../components/login-form";
import { ShellPageHeading } from "../components/shell-page-heading";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";

export function LoginPage() {
  const { t } = useTranslation("settings");
  usePageBreadcrumb([{ label: t("login.title") }]);
  return (
    <>
      <ShellPageHeading title={t("login.title")} />
      <LoginForm />
    </>
  );
}
