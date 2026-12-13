// SPDX-License-Identifier: Apache-2.0

/** What a settings rail and its pane ask of the address and the caller, in every shell. */
import { usePermissions } from "../../hooks/use-permissions";
import { useOrgSlug, useStudioSpace } from "../../hooks/use-scope";
import { MD_AND_UP, useMediaQuery } from "../../hooks/use-media-query";
import type { SettingsScope } from "../../lib/route-access";
import { settingsIndexOf, type SettingsAddressScope } from "./navigation";

/**
 * Whether a scope's index shows the list of sections rather than land on the first one: on a
 * phone, where that list is the page the rail stands for.
 */
export function useSectionListIsPage(): boolean {
  return !useMediaQuery(MD_AND_UP);
}

/**
 * Whether the rail's entries wait on the caller's permissions: the Account shell's entries are
 * open to the signed-in person, so nothing there waits. A rail with no settings scope (the
 * catalogue's kinds) waits like the organization's.
 */
export function useRailReady(scopes: readonly SettingsScope[]): boolean {
  const { ready } = usePermissions();
  return ready || (scopes.length > 0 && scopes.every((scope) => scope === "account"));
}

/** The scope the addresses of this page are filled with, and a scope's index in it. */
export function useSettingsAddress(): {
  scope: SettingsAddressScope;
  index: (scope: SettingsScope) => string;
} {
  const org = useOrgSlug() ?? undefined;
  const space = useStudioSpace() ?? undefined;
  return {
    scope: { org, space },
    index: (scope) => settingsIndexOf(scope, { org, space }),
  };
}
