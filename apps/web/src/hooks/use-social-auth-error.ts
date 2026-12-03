// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  socialAuthErrorCleanup,
  socialAuthErrorCode,
  socialAuthErrorMessage,
} from "../lib/social-auth";

/** The refusal a page shows, and how to set it aside. */
export interface SocialAuthRefusal {
  /** `null` when there is none, or once dismissed. */
  message: string | null;
  dismiss: () => void;
}

/**
 * The refusal a failed social sign-in or link sent this page back with, translated (`fallbackKey`,
 * in `settings`, for a code without a sentence of its own). Read at mount, then dropped from the
 * address so a reload or a step back does not show it again; it stays until `dismiss`: its close
 * button, or the page's next attempt.
 */
export function useSocialAuthError(fallbackKey: string): SocialAuthRefusal {
  const location = useLocation();
  const navigate = useNavigate();
  const [code, setCode] = useState(() => socialAuthErrorCode(location.search));
  useEffect(() => {
    const cleanup = socialAuthErrorCleanup(location);
    if (cleanup) void navigate(cleanup.to, cleanup.options);
  }, [location, navigate]);
  return {
    message: code === null ? null : socialAuthErrorMessage(code, fallbackKey),
    dismiss: () => setCode(null),
  };
}
