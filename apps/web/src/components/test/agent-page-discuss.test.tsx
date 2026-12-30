// SPDX-License-Identifier: Apache-2.0

/** « Discuter dans le Chat », in the « Actions » menu of an agent's page: for which agent, and where it leads. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import type { AgentDetail } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { ReadSpaceProvider } = await import("../../hooks/read-space.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { AgentActions } = await import("../package-detail/agent-actions.tsx");
const { PackageActionsMenu } = await import("../package-detail/package-actions-menu.tsx");
const { SpaceStepDialog } = await import("../space-step-dialog.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const AGENT = "@acme/reporter";
const { mount, spies } = inAcme(container);

/** The menu of the agent's page, read in `spc_b`, under the scope `space`. */
async function menu(over: Partial<AgentDetail>, space = "spc_b") {
  const nothing = { object: "list", data: [], total: 0, hasMore: false, spaces: [], packages: {} };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (path: string) => ({
      data: path === "/api/packages/agents/{scope}/{name}" ? reporter(over) : nothing,
      response: new Response(),
    })) as never),
  );
  let here = "";
  function Here() {
    const { pathname, search } = useLocation();
    here = pathname + search;
    return null;
  }
  const page = await mount(
    <>
      <Here />
      <ReadSpaceProvider spaceId="spc_b">
        <AgentActions packageId={AGENT} />
      </ReadSpaceProvider>
    </>,
    ["spc_a", "spc_b", "spc_c"].map((id) => testSpace(id, ["agents:read", "agents:run"])),
    `/o/acme/s/${space}/agents/${AGENT}`,
  );
  const entry = () =>
    page
      .propsOf(PackageActionsMenu)[0]!
      .sections!.find(({ group }) => group === "execution")
      ?.entries.find(({ label }) => label === "Discuter dans le Chat");
  return {
    entry,
    choose: () => act(async () => entry()!.onSelect!()),
    step: () => page.propsOf(SpaceStepDialog)[0],
    here: () => here,
  };
}

const chat = (space: string, more: Record<string, string> = {}) =>
  `/o/acme/s/${space}/chat?${new URLSearchParams({ agent: AGENT, ...more })}`;

describe("« Discuter dans le Chat » on an agent's page", () => {
  it("opens a new conversation with the agent, in the space of the page", async () => {
    const page = await menu({ message_space_ids: ["spc_b", "spc_c"] });
    await page.choose();
    expect(page.step()).toBeUndefined();
    expect(page.here()).toBe(chat("spc_b"));
  });

  it.each<[string, string, string[] | undefined]>([
    ["takes no message anywhere", "spc_b", []],
    ["takes none in this space", "spc_b", ["spc_c"]],
    ["takes none in any space", "all", []],
    ["says nothing of it", "all", undefined],
  ])("is absent when the agent %s", async (_why, space, message_space_ids) => {
    const page = await menu({ message_space_ids }, space);
    expect(page.entry()).toBeUndefined();
  });

  it("asks for the space in « Tous les espaces », opened on the agent's own", async () => {
    const page = await menu({ message_space_ids: ["spc_b", "spc_c"] }, "all");
    await page.choose();
    const step = page.step()!;
    expect(step).toMatchObject({
      title: "Discuter avec “Rapporteur” dans quel espace ?",
      confirm: "Discuter",
      ownerSpaceId: "spc_b",
    });
    expect(step.spaces.map(({ id }) => id)).toEqual(["spc_b", "spc_c"]);
    await act(async () => step.onConfirm("spc_c"));
    expect(page.here()).toBe(chat("all", { space: "spc_c" }));
  });

  it("goes at once to the only space that offers it", async () => {
    const page = await menu({ message_space_ids: ["spc_c"] }, "all");
    await page.choose();
    expect(page.step()).toBeUndefined();
    expect(page.here()).toBe(chat("all", { space: "spc_c" }));
  });
});
