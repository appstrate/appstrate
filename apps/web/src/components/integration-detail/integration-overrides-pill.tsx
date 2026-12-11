// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { OverridesReset, SpaceValueOverride } from "../../lib/setting-level";
import { OverridesPill } from "../settings/overrides-pill";

/**
 * The overrides pill of an integration's organization-level governance (its default, an agent's
 * pin): the organization's value (`none` while it sets none), each space's own, which may name a
 * connection shared with that space alone, and the reset's consequence, by its `settings` key.
 */
export function IntegrationOverridesPill<T>({
  overrides,
  value,
  none,
  describe,
  same,
  reset,
  consequence,
}: {
  overrides: readonly SpaceValueOverride<T>[];
  value: T | null;
  none: string;
  describe: (value: T, missing: string) => string;
  same: (a: T, b: T | null) => boolean;
  reset: OverridesReset;
  consequence: (organization: T | null, own: T) => string | null;
}) {
  const { t } = useTranslation("settings");
  return (
    <OverridesPill
      type="integration"
      overrides={overrides}
      organization={{
        value,
        label: value ? describe(value, t("integration.admin.unavailableConnection")) : none,
      }}
      format={(own) => describe(own, t("integration.admin.organization.spaceConnection"))}
      same={same}
      reset={reset}
      consequence={(organization, own) => {
        const key = consequence(organization, own);
        return key && t(key);
      }}
    />
  );
}
