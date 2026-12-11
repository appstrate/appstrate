// SPDX-License-Identifier: Apache-2.0

import type { AppConfigFeatures } from "@appstrate/shared-types";
import { GitHubIcon, GoogleIcon, MicrosoftIcon } from "../components/icons";

/**
 * The instance's social sign-in providers, in display order. Each one is on
 * when its `appConfig.features` flag is; a provider is this row and its two
 * locale keys.
 */
export const SOCIAL_PROVIDERS = [
  {
    id: "google",
    icon: GoogleIcon,
    name: "Google",
    feature: "googleAuth",
    continueKey: "login.continueGoogle",
    linkKey: "account.linkGoogle",
  },
  {
    id: "github",
    icon: GitHubIcon,
    name: "GitHub",
    feature: "githubAuth",
    continueKey: "login.continueGithub",
    linkKey: "account.linkGithub",
  },
  {
    id: "microsoft",
    icon: MicrosoftIcon,
    name: "Microsoft",
    feature: "microsoftAuth",
    continueKey: "login.continueMicrosoft",
    linkKey: "account.linkMicrosoft",
  },
] as const;

export type SocialProvider = (typeof SOCIAL_PROVIDERS)[number];
export type InstanceSocialProviderId = SocialProvider["id"];

/** The providers the instance has switched on, in display order. */
export function enabledSocialProviders(
  features: Pick<AppConfigFeatures, SocialProvider["feature"]>,
): SocialProvider[] {
  return SOCIAL_PROVIDERS.filter((provider) => features[provider.feature]);
}
