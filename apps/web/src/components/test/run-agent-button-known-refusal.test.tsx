// SPDX-License-Identifier: Apache-2.0

/**
 * What a click on the run button does with a refusal the readiness already holds. The modal can
 * act on a refusal with a fixable item: the click raises it and sends nothing. When every item is
 * structural the modal has nothing to offer and a held verdict may be stale: the click launches,
 * so the server answers with a fresh verdict.
 *
 * No DOM: the button's handler is read off the element tree and called by hand, the typed
 * client's POST is stubbed. A launch that goes out is the observable difference between the
 * cases: the modal itself opens in component state a static render cannot show.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LaunchRefusal } from "../../lib/run-launch.ts";

// The click reads the scope the address names, not the render's: the tab is on spc_a's page.
installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/o/acme/s/spc_a/agents/@acme/reporter" },
});

const { client } = await import("../../api/client.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { RunAgentButton } = await import("../run-agent-button.tsx");
const { renderInSpace, memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { elementsByTestId } = await import("../../test/testid-walker.tsx");
const { reporter } = await import("../../test/agent-detail.ts");

const AGENT = "@acme/reporter";

const refusalOf = (code: string): LaunchRefusal => ({
  errors: [{ field: "integrations.@acme/crm", code, message: "refused" }] as never,
  version: undefined,
});
const FIXABLE = refusalOf("not_connected");
const INACTIVE = refusalOf("integration_not_active");
const STRUCTURAL = refusalOf("auth_key_serves_no_selected_tool");

/** The run button's click handler, read from one render of the button in the working space. */
function clickHandler(knownRefusal?: LaunchRefusal | null): () => void {
  let onClick: ((e: unknown) => void) | undefined;
  function Probe() {
    const found = elementsByTestId(
      <RunAgentButton
        packageId={AGENT}
        detail={reporter({ space_ids: ["spc_a"], home_space_id: "spc_a" })}
        knownRefusal={knownRefusal}
      />,
    );
    onClick = found.get("run-agent-button")?.onClick as typeof onClick;
    return null;
  }
  renderInSpace(<Probe />, {
    queryClient: memberSpaceClient([testSpace("spc_a", ["agents:run"])]),
    overview: false,
  });
  expect(onClick).toBeDefined();
  return () => onClick!({ preventDefault() {}, stopPropagation() {} });
}

let post: ReturnType<typeof spyOn>;
let stubs: { mockRestore: () => void }[];
let slugs: ReturnType<typeof orgSlugStore.getState>;
beforeEach(() => {
  post = spyOn(client, "POST").mockResolvedValue({ data: { id: "run_1", warnings: [] } });
  stubs = [post, spyOn(console, "warn").mockImplementation(() => {})];
  slugs = orgSlugStore.getState();
  orgSlugStore.setState({ ids: { acme: "org_1" } });
});
afterEach(() => {
  orgSlugStore.setState(slugs);
  for (const s of stubs) s.mockRestore();
});

describe("RunAgentButton — a refusal known before the click", () => {
  it("sends nothing when the refusal holds a fixable item: the recovery modal is asked", async () => {
    clickHandler(FIXABLE)();
    await Bun.sleep(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("sends nothing for an inactive integration: the dialog switches it on", async () => {
    clickHandler(INACTIVE)();
    await Bun.sleep(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("launches when the dialog can act on no item: the server answers with a fresh verdict", async () => {
    clickHandler(STRUCTURAL)();
    await Bun.sleep(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("launches when no refusal is known", async () => {
    clickHandler(null)();
    await Bun.sleep(1);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
