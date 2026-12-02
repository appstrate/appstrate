// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { Button } from "@appstrate/ui/components/button";
import { useAuth } from "../hooks/use-auth";
import { socialErrorCallbackURL } from "../lib/social-auth-error";
import { GitHubIcon, GoogleIcon } from "./icons";

type SocialProvider = "github" | "google";

const PROVIDERS: Record<SocialProvider, { icon: React.ComponentType; labelKey: string }> = {
  github: { icon: GitHubIcon, labelKey: "login.continueGithub" },
  google: { icon: GoogleIcon, labelKey: "login.continueGoogle" },
};

export function SocialSignInButton({
  provider,
  callbackURL: callbackURLProp,
  disabled,
}: {
  provider: SocialProvider;
  callbackURL?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { signInWithSocial } = useAuth();
  const location = useLocation();
  const [loading, setLoading] = useState(false);

  const { icon: Icon, labelKey } = PROVIDERS[provider];

  return (
    <Button
      variant="outline"
      className="text-foreground w-full"
      type="button"
      disabled={loading || disabled}
      onClick={async () => {
        setLoading(true);
        try {
          const redirect = new URLSearchParams(location.search).get("redirect");
          const callbackURL =
            callbackURLProp ?? (redirect ? `/login?redirect=${encodeURIComponent(redirect)}` : "/");
          // A refusal comes back here, next to the button.
          const errorCallbackURL = socialErrorCallbackURL(location.pathname, location.search);
          await signInWithSocial(provider, callbackURL, errorCallbackURL);
        } finally {
          setLoading(false);
        }
      }}
    >
      <Icon />
      {t(labelKey)}
    </Button>
  );
}
