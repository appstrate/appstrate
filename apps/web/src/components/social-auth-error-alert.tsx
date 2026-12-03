// SPDX-License-Identifier: Apache-2.0

import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import type { SocialAuthRefusal } from "../hooks/use-social-auth-error";

/** The refusal a social sign-in or link came back with, beside the buttons that start one. */
export function SocialAuthErrorAlert({
  refusal,
  size,
  className,
}: {
  refusal: SocialAuthRefusal;
  size?: "sm";
  className?: string;
}) {
  const { t } = useTranslation("common");
  if (!refusal.message) return null;
  return (
    <Alert
      variant="destructive"
      size={size}
      className={className}
      action={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("btn.close")}
          data-testid="social-auth-error-dismiss"
          onClick={refusal.dismiss}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      }
    >
      <AlertDescription>{refusal.message}</AlertDescription>
    </Alert>
  );
}
