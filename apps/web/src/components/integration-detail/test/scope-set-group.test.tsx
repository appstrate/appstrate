// SPDX-License-Identifier: Apache-2.0

/**
 * The permission sets group of the connect dialog: one box per set naming what it requests,
 * disabled when the dialog can offer none of its scopes, absent when the organization has no
 * set, and saying how the list loads or fails.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import i18n, { i18nReady } from "../../../i18n.ts";
import { $api } from "../../../api/client.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import type { IntegrationScopeSet } from "../../../hooks/use-scope-sets.ts";
import { scopeHeader } from "../../../lib/scoping-headers.ts";
import {
  scopeChoiceFor,
  scopeSetSource,
  toggleSource,
  type ScopeSelection,
  type ScopeTarget,
} from "../connect-scope-choice.ts";
import { ScopeSetGroup } from "../scope-set-group.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      scope_catalog: [
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        { value: "gmail.send", label: "Envoyer des courriels" },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const CHOICE = scopeChoiceFor(MANIFEST.auths?.google);
if (!CHOICE) throw new Error("expected a choice");
const TARGET: ScopeTarget = {
  packageId: "@acme/gmail",
  authKey: "google",
  manifest: MANIFEST,
  choice: CHOICE,
  tools: [],
};

const SET: IntegrationScopeSet = {
  id: "s1",
  auth_key: "google",
  name: "Envoi",
  description: null,
  scopes: ["gmail.compose", "gmail.send"],
  unknown_scopes: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const BOX = "connect-scopes-set-google-s1";
const DISABLED = new RegExp(`disabled=""[^>]*id="${BOX}"|id="${BOX}"[^>]*disabled=""`);
const NONE: ScopeSelection = { manual: [], dropped: [], sources: [] };

/** The list is the seeded sets, or still loading, or a failure. */
function renderGroup(
  list: IntegrationScopeSet[] | "loading" | Error = [SET],
  selection: ScopeSelection = NONE,
): string {
  const queryClient = new QueryClient();
  const { queryKey } = $api.queryOptions(
    "get",
    "/api/integrations/{packageId}/auths/{authKey}/scope-sets",
    {
      params: {
        path: { packageId: TARGET.packageId, authKey: TARGET.authKey },
        header: scopeHeader(null, null),
      },
    },
  );
  if (Array.isArray(list))
    queryClient.setQueryData(queryKey, { object: "list", data: list, hasMore: false });
  else {
    const query = queryClient.getQueryCache().build(queryClient, { queryKey });
    query.setState(
      list === "loading"
        ? { fetchStatus: "fetching" }
        : { status: "error", fetchStatus: "idle", error: list },
    );
  }
  return render(<ScopeSetGroup {...TARGET} selection={selection} onChange={() => {}} />, {
    queryClient,
  });
}

describe("ScopeSetGroup", () => {
  it("lists each set as an unticked box naming the permissions it requests", () => {
    const html = renderGroup();
    expect(html).toContain(i18n.t("settings:integration.scopeSets.title"));
    expect(html).toContain("Envoi");
    expect(html).toContain("Rédiger des brouillons, Envoyer des courriels");
    expect(html).not.toMatch(DISABLED);
  });

  it("puts the set's description before its permissions", () => {
    expect(renderGroup([{ ...SET, description: "Pour les relances" }])).toContain(
      "Pour les relances · Rédiger des brouillons, Envoyer des courriels",
    );
  });

  it("ticks a chosen set", () => {
    expect(renderGroup([SET], toggleSource(NONE, scopeSetSource(CHOICE, SET)))).toMatch(
      new RegExp(`aria-checked="true"[^>]*id="${BOX}"|id="${BOX}"[^>]*aria-checked="true"`),
    );
  });

  it("disables a set the dialog can offer no scope of", () => {
    expect(renderGroup([{ ...SET, scopes: ["gmail.gone"] }])).toMatch(DISABLED);
  });

  it("says the list is loading, then that it failed", () => {
    expect(renderGroup("loading")).toContain(i18n.t("common:loading"));
    expect(renderGroup(new Error("boom"))).toContain(
      'data-testid="connect-scopes-set-google-error"',
    );
  });

  it("renders nothing when the organization has no set for the auth", () => {
    expect(renderGroup([])).toBe("");
  });
});
