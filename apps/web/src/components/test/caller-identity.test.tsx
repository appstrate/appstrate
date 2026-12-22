// SPDX-License-Identifier: Apache-2.0

/** A caller's name and icon, the same wherever an integration's recorded calls are shown. */

import { describe, expect, it } from "bun:test";
import type { IntegrationCall } from "../../hooks/use-integration-usage.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { API_CALL, CALL } from "../../test/integration-call-fixture.ts";

installSpaStorage();

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { agentsKeys } = await import("../../lib/query-keys.ts");
const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../test/space-context.ts");
const { useCaller } = await import("../../hooks/use-caller.tsx");
const { CallerIdentity } = await import("../caller-identity.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

function Probe({ call, count }: { call: IntegrationCall; count?: number }) {
  return <CallerIdentity caller={useCaller()(call, count)} />;
}

function draw(call: Partial<IntegrationCall>, count?: number) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read"])]);
  queryClient.setQueryData(agentsKeys.list(TEST_ORG.id, "spc_a"), [
    { id: "@acme/triage", display_name: "Triage", icon: "emoji:🦊", color: "blue" },
  ]);
  return renderInSpace(<Probe call={{ ...CALL, ...call }} count={count} />, {
    spanning: false,
    queryClient,
  });
}

const NO_AGENT = { agent_package_id: null, agent_name: null };

describe("an agent", () => {
  it("wears its own tile", () => {
    const html = draw({});
    expect(html).toContain("Triage");
    expect(html).toContain("🦊");
    expect(html).toContain("bg-identity-blue-tile");
  });

  it("the reader cannot see keeps its name, on the default tile", () => {
    const html = draw({ agent_package_id: "@acme/hidden", agent_name: "Caché" });
    expect(html).toContain("Caché");
    expect(html).not.toContain("🦊");
    expect(html).toContain("size-4");
  });
});

describe("a caller no agent names", () => {
  it("has a neutral tile when a run made the call, faded once its agent is gone", () => {
    const inline = draw({ ...NO_AGENT, origin: "inline_run", actor_name: "Marie" });
    expect(inline).toContain("Run inline · Marie");
    expect(inline).toContain("bg-muted");
    expect(inline).not.toContain("opacity-50");
    const deleted = draw({ ...NO_AGENT, origin: "deleted_agent", actor_name: "Marie" });
    expect(deleted).toContain(">Agent supprimé<");
    expect(deleted).toContain("opacity-50");
  });

  it("has the glyph of a conversation or of an outside client", () => {
    const chat = draw({ ...API_CALL, origin: "chat" });
    expect(chat).toContain("Conversation · Marie");
    expect(chat).toContain("lucide-message-square");
    const api = draw(API_CALL);
    expect(api).toContain("API ou client MCP · Marie");
    expect(api).toContain("lucide-globe");
  });

  it("is worded for the calls it counts", () => {
    expect(draw({ ...API_CALL, actor_name: null }, 2)).toContain("API et clients MCP");
  });
});
