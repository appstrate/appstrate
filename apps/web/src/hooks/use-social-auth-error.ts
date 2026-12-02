// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  socialAuthErrorCode,
  socialAuthErrorMessage,
  withoutSocialAuthError,
} from "../lib/social-auth-error";

/**
 * The refusal a failed social sign-in or link sent this page back with, translated (`fallbackKey`,
 * in `settings`, for a code without a sentence of its own); `null` when none. Read at mount, then
 * dropped from the address so a reload or a step back does not show it again.
 */
export function useSocialAuthError(fallbackKey: string): string | null {
  const location = useLocation();
  const navigate = useNavigate();
  const urlCode = socialAuthErrorCode(location.search);
  const [code] = useState(urlCode);
  useEffect(() => {
    if (urlCode === null) return;
    void navigate(
      { search: withoutSocialAuthError(location.search), hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [urlCode, location.search, location.hash, location.state, navigate]);
  return code === null ? null : socialAuthErrorMessage(code, fallbackKey);
}
