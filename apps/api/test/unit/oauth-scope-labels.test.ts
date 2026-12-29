// SPDX-License-Identifier: Apache-2.0

/**
 * Parity guard for the labels of OAuth scopes.
 *
 * The hosted consent screen (`modules/oidc/pages/consent.ts`, server-rendered French HTML) is where
 * a person grants the authorization. A scope with no description there falls back to its raw string,
 * silently: the person is asked to authorize `llm-proxy:call` verbatim. This test catches it.
 *
 * The dashboard's client form names permissions with the labels API keys use (`permissions.label.*`,
 * held complete by `apps/web/src/lib/test/permission-labels.test.ts`), and the identity scopes with
 * its own `oauthClients.scopeLabels.*`.
 */

import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import { join } from "node:path";
import { setModulePermissionsProvider } from "@appstrate/core/permissions";
import { getAppstrateScopes, OIDC_IDENTITY_SCOPES } from "../../src/modules/oidc/auth/scopes.ts";
import { SCOPE_DESCRIPTIONS_FR } from "../../src/modules/oidc/pages/consent.ts";
import { collectModulePermissions } from "../../src/lib/modules/module-loader.ts";
import mcpModule from "../../src/modules/mcp/index.ts";
import oidcModule from "../../src/modules/oidc/index.ts";
import webhooksModule from "../../src/modules/webhooks/index.ts";

const LOCALES_DIR = join(import.meta.dir, "../../../web/src/locales");

async function scopeLabelKeys(locale: "fr" | "en"): Promise<string[]> {
  const file = (await Bun.file(join(LOCALES_DIR, locale, "settings.json")).json()) as Record<
    string,
    string
  >;
  const prefix = "oauthClients.scopeLabels.";
  return Object.entries(file)
    .filter(([key, value]) => key.startsWith(prefix) && value.trim().length > 0)
    .map(([key]) => key.slice(prefix.length));
}

describe("OAuth scope labels", () => {
  beforeEach(() => {
    const snapshot = collectModulePermissions([mcpModule, oidcModule, webhooksModule]);
    setModulePermissionsProvider(() => snapshot);
  });
  afterEach(() => {
    setModulePermissionsProvider(null);
  });

  it("the consent screen describes every requestable scope, and no other", () => {
    expect(Object.keys(SCOPE_DESCRIPTIONS_FR).sort()).toEqual([...getAppstrateScopes()].sort());
  });

  it("the dashboard locales label every identity scope (fr + en)", async () => {
    const [fr, en] = await Promise.all([scopeLabelKeys("fr"), scopeLabelKeys("en")]);
    expect(fr.sort()).toEqual([...OIDC_IDENTITY_SCOPES].sort());
    expect(en.sort()).toEqual([...OIDC_IDENTITY_SCOPES].sort());
  });
});
