// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ShellPageHeading } from "../components/shell-page-heading";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { FieldError } from "@appstrate/ui/components/field";
import { FormItem } from "@/components/app-ui/form-item";
import { client } from "../api/client";
import { rememberOrg } from "../stores/scope-memory-store";
import { errorMessage } from "../lib/mutation-error";

export function WelcomePage() {
  const { t } = useTranslation(["settings", "common"]);
  usePageBreadcrumb([{ label: t("welcome.title") }]);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const orgId = searchParams.get("org");

  const [displayName, setDisplayName] = useState("");
  const [loading, setLoading] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const finishAndRedirect = () => {
    if (orgId) {
      rememberOrg(orgId);
    }
    navigate("/");
    window.location.reload();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    setLoading(true);

    try {
      if (displayName.trim()) {
        // Non-2xx throws ApiError (RFC 9457 detail) via the client middleware.
        await client.POST("/api/welcome/setup", {
          body: { displayName: displayName.trim() },
        });
      }

      finishAndRedirect();
    } catch (err) {
      setServerError(errorMessage(err));
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <ShellPageHeading title={t("welcome.title")} description={t("welcome.subtitle")} />

      <form onSubmit={handleSubmit}>
        <div className="flex flex-col gap-4">
          <FormItem id="displayName" label={t("account.displayName")}>
            <Input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder={t("login.namePlaceholder")}
              autoComplete="name"
              autoFocus
            />
          </FormItem>

          <FieldError>{serverError}</FieldError>

          <PendingButton className="w-full" type="submit" pending={loading}>
            {t("welcome.save")}
          </PendingButton>
        </div>
      </form>
    </div>
  );
}
