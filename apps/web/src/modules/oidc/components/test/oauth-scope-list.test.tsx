// SPDX-License-Identifier: Apache-2.0

/**
 * The scope checklist of the OAuth client modal draws nothing from a default
 * while the catalogue is on its way: a skeleton, not the three required scopes
 * (which the full list would then grow past). A failed read says so.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../../../i18n.ts";
import { render } from "../../../../test/render.tsx";
import { renderAtAddress } from "../../../../test/render-at-address.ts";
import { useOAuthScopes } from "../../hooks/use-oauth-clients.ts";
import { ScopeList } from "../oauth-client-form-modal.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const selected = ["openid", "profile", "email", "runs:read"];

function list(scopes: string[] | undefined, error: unknown = null, held = selected): string {
  return render(<ScopeList scopes={scopes} error={error} selected={held} onChange={() => {}} />);
}

describe("useOAuthScopes", () => {
  it("reads the catalogue from the organization's settings, where no space is current", () => {
    let fetchStatus = "";
    function Probe() {
      ({ fetchStatus } = useOAuthScopes("org"));
      return null;
    }
    renderAtAddress(<Probe />, { path: "/o/acme/settings/oauth" });
    expect(fetchStatus).toBe("fetching");
  });
});

describe("ScopeList", () => {
  it("draws a skeleton, no checkbox, while the catalogue loads", () => {
    const html = list(undefined);
    expect(html).toContain("animate-pulse");
    expect(html).not.toContain("oauth-scope-openid");
  });

  it("says so when the catalogue read failed", () => {
    const html = list(undefined, new Error("boom"));
    expect(html).not.toContain("animate-pulse");
    expect(html).not.toContain("oauth-scope-openid");
  });

  it("draws the server's list once known", () => {
    const html = list(["openid", "profile", "email", "offline_access"]);
    expect(html).toContain("oauth-scope-offline_access");
  });

  it("picks the permissions as API keys do, outside the identity checklist", () => {
    const html = list(["openid", "runs:read", "schedules:read"]);
    expect(html).toContain("oauth-scope-openid");
    expect(html).not.toContain("oauth-scope-runs:read");
    expect(html).toContain(i18n.t("settings:permissions.resource.runs"));
  });

  it("counts out a stored scope the client's level no longer offers", () => {
    const offered = ["openid", "runs:read", "schedules:read"];
    expect(list(offered, null, [...selected, "llm-proxy:call"])).toBe(list(offered));
  });
});
