// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { AuthRefreshError } from "../../../hooks/use-auth";
import { errorMessage } from "../../../lib/mutation-error";
import { OidcCallbackError } from "./oidc";

/** Why the sign-in did not complete, in the reader's language. */
export function signInFailureText(t: TFunction<"settings">, error: unknown): string {
  if (error instanceof AuthRefreshError) return t("login.callback.noSession");
  if (!(error instanceof OidcCallbackError)) return errorMessage(error);
  return error.code === "refused"
    ? t("login.callback.refused", { reason: error.reason })
    : t("login.callback.invalid");
}
