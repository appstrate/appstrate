// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { Button } from "@appstrate/ui/components/button";
import { useAuth } from "../hooks/use-auth";
import { socialSignInRequest } from "../lib/social-auth";
import { SOCIAL_PROVIDERS, type InstanceSocialProviderId } from "../lib/social-providers";

export function SocialSignInButton({
  provider,
  callbackURL: callbackURLProp,
  disabled,
}: {
  provider: InstanceSocialProviderId;
  callbackURL?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { signInWithSocial } = useAuth();
  const location = useLocation();
  const [loading, setLoading] = useState(false);

  const { icon: Icon, continueKey } = SOCIAL_PROVIDERS.find((p) => p.id === provider)!;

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
      {t(continueKey)}
    </Button>
  );
}
