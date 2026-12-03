// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { Button } from "@appstrate/ui/components/button";
import { useAuth } from "../hooks/use-auth";
import { socialSignInRequest } from "../lib/social-auth-error";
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
          await signInWithSocial(socialSignInRequest(provider, location, callbackURLProp));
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
