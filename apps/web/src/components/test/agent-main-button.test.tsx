// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's main button: « Discuter » opens the chat on the agent, in the reader's scope, once
 * the space is known; « Lancer » everywhere else. The mark's badge follows the agent.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installFakeStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode } = await import("../../test/mount-node.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { AgentMainButton } = await import("../agent-main-button.tsx");
const { SpaceStepDialog } = await import("../space-step-dialog.tsx");
const { PackageCard } = await import("../package-card.tsx");
const { usePackageNameColumn } = await import("../package-columns.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
orgSlugStore.setState({ ids: { acme: "org_1" } });

const GRANTS = ["agents:read", "agents:run", "chat:read", "chat:write", "mcp:read"];
const AGENT = { packageId: "@acme/reporter", displayName: "Rapporteur" };
const TALKS = { interactionMode: "conversation", published: true } as const;

let page: Awaited<ReturnType<typeof mountNode>> | undefined;
afterEach(async () => {
  await page?.unmount();
  page = undefined;
});

function Address() {
  const { pathname, state } = useLocation();
  return <p>{`${pathname} ${JSON.stringify(state)}`}</p>;
}

interface Fiber {
  type: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
}

/**
 * The space step mounted under `at`, read in React's tree: Base UI draws a dialog only where a
 * document existed when the process first loaded it, which another test file decides.
 */
function spaceStep(at: HTMLElement) {
  const key = Object.keys(at).find((name) => name.startsWith("__reactContainer$"))!;
  const root = (at as unknown as Record<string, { stateNode: { current: Fiber } }>)[key]!;
  const find = (fiber: Fiber | null): Fiber | null =>
    fiber && (fiber.type === SpaceStepDialog ? fiber : (find(fiber.child) ?? find(fiber.sibling)));
  return find(root.stateNode.current)?.memoizedProps as
    Parameters<typeof SpaceStepDialog>[0] | undefined;
}

const mount = async (scope: string, spaceIds: string[], at = container()) =>
  (page = await mountNode(
    at,
    <>
      <AgentMainButton {...AGENT} {...TALKS} spaceIds={spaceIds} showLabel />
      <Address />
    </>,
    [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)],
    `/o/acme/s/${scope}/agents`,
  ));

describe("« Discuter »", () => {
  it("opens the chat of the selected space with the agent handed over", async () => {
    const { press, text } = await mount("spc_a", ["spc_a", "spc_b"]);
    await press("Discuter");
    expect(text()).toContain(
      '/o/acme/s/spc_a/chat {"composerAgent":{"packageId":"@acme/reporter","spaceId":"spc_a"}}',
    );
  });

  it("opens at once across spaces when one fits, in « Tous les espaces »", async () => {
    const { press, text } = await mount("all", ["spc_b"]);
    await press("Discuter");
    expect(text()).toContain(
      '/o/acme/s/all/chat {"composerAgent":{"packageId":"@acme/reporter","spaceId":"spc_b"}}',
    );
  });

  it("opens nothing before a space is picked, where several fit", async () => {
    const at = container();
    const { press, text } = await mount("all", ["spc_a", "spc_b"], at);
    expect(spaceStep(at)).toBeUndefined();
    await press("Discuter");
    const step = spaceStep(at)!;
    expect(step.title).toBe("Discuter avec “Rapporteur” dans quel espace ?");
    expect(step.spaces.map((space) => space.id)).toEqual(["spc_a", "spc_b"]);
    expect(text()).toContain("/o/acme/s/all/agents null");

    await act(async () => step.onConfirm("spc_b"));
    expect(text()).toContain(
      '/o/acme/s/all/chat {"composerAgent":{"packageId":"@acme/reporter","spaceId":"spc_b"}}',
    );
  });
});

const drawn = (over: object, permissions = GRANTS) =>
  renderInSpace(<AgentMainButton {...AGENT} {...TALKS} spaceIds={["spc_a"]} {...over} />, {
    spanning: false,
    queryClient: memberSpaceClient([testSpace("spc_a", permissions)]),
  });

describe("the main button", () => {
  it("is « Discuter » in place of « Lancer », never both", () => {
    const html = drawn({});
    expect(html).toContain("discuss-agent-button");
    expect(html).not.toContain("run-agent-button");
  });

  it("stays « Discuter » where only the run is held back", () => {
    const html = drawn({ disabled: true, disabledTitle: "Aucun modèle" });
    expect(html).toContain("discuss-agent-button");
    expect(html).not.toContain('disabled=""');
  });

  it("is « Discuter » on a draft of the reader's own", () => {
    const html = drawn({ published: false, homeSpaceId: "spc_a" }, [...GRANTS, "agents:write"]);
    expect(html).toContain("discuss-agent-button");
  });

  it("is « Lancer » without the mark, a definition to talk to or a chat that may act", () => {
    for (const html of [
      drawn({ interactionMode: null }),
      drawn({ published: false, homeSpaceId: "spc_a" }),
      drawn({}, ["agents:read", "agents:run", "chat:read"]),
    ]) {
      expect(html).toContain("run-agent-button");
      expect(html).not.toContain("discuss-agent-button");
    }
  });
});

describe("the « Conversation » badge", () => {
  const item = {
    id: "@acme/reporter",
    displayName: "Un nom d'agent vraiment très long pour un petit écran",
    type: "agent",
  } as const;
  function Name({ mode }: { mode: "conversation" | null }) {
    return usePackageNameColumn("agent").cell({ ...item, interactionMode: mode });
  }
  const inSpace = (node: React.ReactElement) =>
    renderInSpace(node, {
      spanning: false,
      queryClient: memberSpaceClient([testSpace("spc_a", GRANTS)]),
    });

  it("follows the name on the card, which is cut before it", () => {
    const html = inSpace(<PackageCard {...item} interactionMode="conversation" />);
    expect(html).toMatch(
      /<h2 class="[^"]*truncate[^"]*">.*<\/h2><span class="[^"]*shrink-0[^"]*">Conversation</,
    );
    expect(inSpace(<PackageCard {...item} interactionMode={null} />)).not.toContain("Conversation");
  });

  it("is its icon alone in a narrow table, the word from 32rem", () => {
    const html = inSpace(<Name mode="conversation" />);
    expect(html).toMatch(/<svg[^>]*@lg\/table:hidden[^>]*aria-label="Conversation"/);
    expect(html).toMatch(/class="[^"]*hidden @lg\/table:inline[^"]*">Conversation</);
    expect(inSpace(<Name mode={null} />)).not.toContain("Conversation");
  });
});
