// SPDX-License-Identifier: Apache-2.0

/**
 * An action naming no space, from « Tous les espaces »: no space that fits = nothing offered, one =
 * it acts there with no step, several = it asks (`useSpaceStep`) and acts in the pick, reading
 * what the act opens there first (`prepare`). In a space it acts there, never asking.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { SpaceStepRequest } from "../use-space-step.tsx";

installSpaStorage({ location: { pathname: "/o/acme/s/all/dashboard" } });

const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { learnOrgSlugs } = await import("../../lib/request-scope.ts");

const stepModule = await import("../use-space-step.tsx");
const asked: SpaceStepRequest[] = [];
beforeAll(() => {
  mock.module("../use-space-step.tsx", () => ({
    ...stepModule,
    useSpaceStep: () => ({
      ask: (request: SpaceStepRequest) => asked.push(request),
      node: null,
      pending: false,
    }),
  }));
});
afterAll(() => mock.module("../use-space-step.tsx", () => stepModule));

const { useSpaceAction } = await import("../use-space-action.tsx");

const RUN = { permission: "agents:run" };
const SPACES = [
  testSpace("spc_a", ["agents:read"]),
  testSpace("spc_b", ["agents:run"]),
  testSpace("spc_c", ["agents:run"]),
  testSpace("spc_d", ["agents:run"]),
];

type Options = Parameters<typeof useSpaceAction>[2];

function setup(among: readonly string[] | undefined, options?: Options, spanning = true) {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
  const qc: QueryClient = memberSpaceClient(SPACES);
  const box: { current?: ReturnType<typeof useSpaceAction> } = {};
  const Probe = () => {
    box.current = useSpaceAction(RUN, among, options);
    return null;
  };
  renderInSpace(<Probe />, { spanning, queryClient: qc });
  return box as { current: ReturnType<typeof useSpaceAction> };
}

describe("useSpaceAction across spaces", () => {
  beforeEach(() => {
    asked.length = 0;
  });

  it("offers nothing where no space of the object grants the need", () => {
    const action = setup(["spc_a"]);
    const acted: string[] = [];
    expect(action.current.offered).toBe(false);
    expect(action.current.ready).toBe(false);
    action.current.run((id) => acted.push(id));
    expect(acted).toEqual([]);
    expect(asked).toHaveLength(0);
  });

  it("acts at once in the only space that fits, without a step", () => {
    const action = setup(["spc_a", "spc_c"]);
    const acted: string[] = [];
    action.current.run((id) => acted.push(id));
    expect(acted).toEqual(["spc_c"]);
    expect(asked).toHaveLength(0);
  });

  it("asks which space when several fit, and acts in the pick only", async () => {
    const action = setup(["spc_b", "spc_c"], {
      step: { title: "Lancer “X” dans quel espace ?", confirm: "Lancer", excludedReason: "absent" },
    });
    const acted: string[] = [];
    action.current.run((id) => acted.push(id));
    expect(acted).toEqual([]);
    expect(asked).toHaveLength(1);
    const [request] = asked;
    expect(request!.spaces.map((s) => s.id)).toEqual(["spc_b", "spc_c"]);
    expect(request!.title).toBe("Lancer “X” dans quel espace ?");
    expect(request!.confirm).toBe("Lancer");
    // spc_d grants the need but lacks the object: one space is left out, and why.
    expect(request!.excluded).toEqual({ count: 1, reason: "absent" });
    await request!.onPick("spc_c");
    expect(acted).toEqual(["spc_c"]);
  });

  it("gives no summary line without a reason or without a space left out", () => {
    setup(["spc_b", "spc_c"], { step: { title: "t", confirm: "c" } }).current.run(() => {});
    expect(asked[0]!.excluded).toBeUndefined();
    // Three spaces fit and none is left out.
    setup(undefined, {
      step: { title: "t", confirm: "c", excludedReason: "absent" },
    }).current.run(() => {});
    expect(asked[1]!.spaces).toHaveLength(3);
    expect(asked[1]!.excluded).toBeUndefined();
  });

  it("reads before acting in the pick, and keeps the step open when the read fails", async () => {
    const reads: string[] = [];
    let fails = false;
    const action = setup(["spc_b", "spc_c"], {
      step: { title: "t", confirm: "c" },
      prepare: async (spaceId, act) => {
        reads.push(spaceId);
        if (fails) throw new Error("read failed");
        return act;
      },
    });
    const acted: string[] = [];
    action.current.run((id) => acted.push(id));
    const [request] = asked;
    fails = true;
    await expect(Promise.resolve(request!.onPick("spc_b"))).rejects.toThrow("read failed");
    expect(acted).toEqual([]);
    fails = false;
    await request!.onPick("spc_c");
    expect(reads).toEqual(["spc_b", "spc_c"]);
    expect(acted).toEqual(["spc_c"]);
  });

  it("runIn acts in a named space that fits, and in none else", () => {
    const action = setup(["spc_b", "spc_c"], { step: { title: "t", confirm: "c" } });
    const acted: string[] = [];
    action.current.runIn("spc_b", (id) => acted.push(id));
    action.current.runIn("spc_d", (id) => acted.push(id));
    expect(acted).toEqual(["spc_b"]);
    expect(asked).toHaveLength(0);
  });
});

describe("useSpaceAction in a space", () => {
  beforeEach(() => {
    asked.length = 0;
  });

  it("acts in the working space, never asking", () => {
    const action = setup(undefined, { step: { title: "t", confirm: "c" } }, false);
    expect(action.current.spanning).toBe(false);
    const acted: string[] = [];
    action.current.run((id) => acted.push(id));
    expect(acted).toEqual(["spc_a"]);
    expect(asked).toHaveLength(0);
  });
});
