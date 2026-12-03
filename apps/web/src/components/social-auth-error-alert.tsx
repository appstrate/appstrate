// SPDX-License-Identifier: Apache-2.0

import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { useSocialAuthError } from "../hooks/use-social-auth-error";

/** The refusal a social sign-in or link came back with, beside the buttons that start one. */
export function SocialAuthErrorAlert({
  fallbackKey,
  size,
  className,
}: {
  /** The generic sentence (`settings`) for a code without one of its own. */
  fallbackKey: string;
  size?: "sm";
  className?: string;
}) {
  const message = useSocialAuthError(fallbackKey);
  if (!message) return null;
  return (
    <Alert variant="destructive" size={size} className={className}>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}
