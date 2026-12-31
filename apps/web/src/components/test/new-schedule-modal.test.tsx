// SPDX-License-Identifier: Apache-2.0

/**
 * The new-schedule form. A new schedule fires every day at 9, in UTC. Who it runs as, the version
 * and the model are chosen in the same create, folded: an agent never published fires only its
 * draft, and a model no organization credential serves is refused. Running as its creator, the
 * create names the connection the creator's fallback binds, from their verdict for the version
 * the fires run.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { AgentDetail } from "@appstrate/shared-types";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
});

const { ScheduleFieldsReady } = await import("../new-schedule-modal.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const { authStore } = await import("../../stores/auth-store.ts");

// Signed out, the session read settled: the state the boot resync leaves without a session.
authStore.setState({ user: null, profile: null, loading: false });

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const t = (key: string) => i18nModule.default.t(`agents:${key}`);

const DEPS = {
  version: "1.0.0",
  inputWrapper: {
    schema: { type: "object", properties: {} },
    values: {},
    locked_fields: [],
  } as unknown as AgentDetail["input"],
  message: null,
  persistedModelId: null,
  persistedGenerationConfig: null,
  homeWritable: true,
  hasFileInputs: false,
  agentIntegrations: [],
  skills: [],
};

function renderForm(qc = new QueryClient()): string {
  const snapshot = spyOn(authStore, "getInitialState").mockReturnValue({
    ...authStore.getInitialState(),
    user: { id: "usr_bob", email: "bob@acme.test", emailVerified: true },
  });
  try {
    return render(
      <ScheduleFieldsReady
        deps={DEPS}
        agentId="@acme/mailer"
        agentName="Mailer"
        message=""
        onMessageChange={() => {}}
        onCreated={() => {}}
        onCancel={() => {}}
      />,
      { queryClient: qc },
    );
  } finally {
    snapshot.mockRestore();
  }
}

describe("ScheduleFieldsReady", () => {
  it("starts every day at 9, in UTC, wherever its author's browser is", () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/Toronto";
    let html: string;
    try {
      html = renderForm();
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
    expect(html).toContain("0 9 * * *");
    expect(html).not.toContain("0 9 * * 1-5");
    expect(html).toMatch(/id="frequency-timezone"[^>]*>(<[^>]+>)*UTC</);
  });

  it("offers who it runs as, the version and the model in the create itself", () => {
    const html = renderForm();
    expect(html).toContain(t("schedule.optionsTitle"));
  });

  it("asks no readiness verdict to write: the server names the creator's fallback", () => {
    const qc = new QueryClient();
    renderForm(qc);
    // A schedule run as its creator keeps the readiness query disabled: only one run as another
    // member reads it, for the shared connections to offer.
    const asked = qc
      .getQueryCache()
      .getAll()
      .some(
        (query) =>
          query.queryKey[1] === "/api/agents/{scope}/{name}/connection-readiness" &&
          query.isActive(),
      );
    expect(asked).toBe(false);
  });
});
