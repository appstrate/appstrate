// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import {
  allApprovedToolNames,
  judgeToolSpacePolicy,
  namedToolSelection,
  resolveEffectiveToolCatalog,
  unblockedApprovedToolNames,
  type ToolSnapshotView,
} from "../../../src/services/integration-tool-catalog.ts";
import platformManifest from "../../../../../scripts/system-packages/integration-platform-1.5.0/manifest.json";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { fillerApprovals } from "../../helpers/tool-policy.ts";

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

const manifest = (opts: { declared?: string[]; open?: boolean; hidden?: string[] }) =>
  remoteIntegrationManifest({
    name: "@me/remote",
    ...(opts.declared
      ? { tools_policy: Object.fromEntries(opts.declared.map((n) => [n, {}])) }
      : {}),
    allowUndeclaredTools: opts.open,
    hiddenTools: opts.hidden,
  });

function snap(
  tools: Record<string, { fp?: string; changed?: boolean }>,
  truncated = false,
): ToolSnapshotView {
  return {
    truncated,
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      fingerprint: t.fp ?? FP_A,
      changed_at: t.changed ? "2026-01-01T00:00:00Z" : null,
    })),
  };
}

/** The organization's `approvals`; `organizationBlocks` are blocked too: they hold in every space, as the policy read gives them. */
const policy = (
  approvals: [string, string][] = [],
  blocks: string[] = [],
  organizationBlocks: string[] = [],
) => ({
  approvals: approvals.map(([tool_name, fingerprint]) => ({ tool_name, fingerprint })),
  blocks: [...new Set([...blocks, ...organizationBlocks])],
  organizationBlocks,
});

function one(
  m: IntegrationManifest,
  name: string,
  p: ReturnType<typeof policy>,
  snapshots: ToolSnapshotView[],
) {
  return resolveEffectiveToolCatalog({
    integration: m,
    policy: judgeToolSpacePolicy(p, m),
    snapshots,
  }).find((e) => e.name === name)!;
}

describe("resolveEffectiveToolCatalog — declared tools", () => {
  const m = manifest({ declared: ["t"] });
  it("available when listed; modified mirrors changed_at", () => {
    expect(one(m, "t", policy(), [snap({ t: {} })])).toMatchObject({
      status: "available",
      origin: "declared",
      modified: false,
    });
    expect(one(m, "t", policy(), [snap({ t: { changed: true } })]).modified).toBe(true);
  });
  it("missing when a snapshot exists and lacks it", () => {
    expect(one(m, "t", policy(), [snap({ x: {} })]).status).toBe("missing");
  });
  it("available without any snapshot", () => {
    expect(one(m, "t", policy(), []).status).toBe("available");
  });
  it("never missing when any snapshot is truncated", () => {
    expect(one(m, "t", policy(), [snap({ x: {} }), snap({}, true)]).status).toBe("available");
  });
  it("missing only when every snapshot lacks it; present in one is enough", () => {
    expect(one(m, "t", policy(), [snap({ x: {} }), snap({ y: {} })]).status).toBe("missing");
    expect(one(m, "t", policy(), [snap({ x: {} }), snap({ t: { fp: FP_B } })]).status).toBe(
      "available",
    );
  });
  it("modified when any listing snapshot changed", () => {
    const e = one(m, "t", policy(), [
      snap({ t: { fp: FP_A } }),
      snap({ t: { fp: FP_B, changed: true } }),
    ]);
    expect(e.modified).toBe(true);
  });
  it("blocked wins", () => {
    expect(one(m, "t", policy([], ["t"]), [snap({ t: {} })]).status).toBe("blocked");
    expect(one(m, "t", policy([], ["t"]), [snap({})]).status).toBe("blocked");
  });
  it("says who blocked it: the space, the organization, the organization when both did", () => {
    const listed = [snap({ t: {} })];
    expect(one(m, "t", policy([], ["t"]), listed)).toMatchObject({
      status: "blocked",
      block_level: "space",
    });
    expect(one(m, "t", policy([], [], ["t"]), listed)).toMatchObject({
      status: "blocked",
      block_level: "organization",
    });
    expect(one(m, "t", policy([], ["t"], ["t"]), listed).block_level).toBe("organization");
    expect(one(m, "t", policy(), listed).block_level).toBeUndefined();
  });
  it("pinned and listed at the approved definition: available, not modified", () => {
    expect(one(m, "t", policy([["t", FP_A]]), [snap({ t: { changed: true } })])).toMatchObject({
      origin: "declared",
      status: "available",
      modified: false,
    });
  });
  it("pinned and listed at another definition only: pending, modified", () => {
    const entries = resolveEffectiveToolCatalog({
      integration: m,
      policy: judgeToolSpacePolicy(policy([["t", FP_B]]), m),
      snapshots: [snap({ t: {} })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ origin: "declared", status: "pending", modified: true });
  });
  it("pinned but unlisted: as an unpinned tool (missing, or available without evidence)", () => {
    expect(one(m, "t", policy([["t", FP_B]]), [snap({ x: {} })]).status).toBe("missing");
    expect(one(m, "t", policy([["t", FP_B]]), []).status).toBe("available");
  });
});

describe("resolveEffectiveToolCatalog — undeclared tools on a closed catalog", () => {
  const m = manifest({ declared: ["d"] });
  it("listed and not approved: pending, origin listed", () => {
    expect(one(m, "u", policy(), [snap({ d: {}, u: {} })])).toMatchObject({
      status: "pending",
      origin: "listed",
      modified: false,
    });
  });
  it("carries the description the server listed; none when no listing has one", () => {
    const described: ToolSnapshotView = {
      truncated: false,
      tools: [
        { name: "u", fingerprint: FP_A, changed_at: null, definition: null },
        { name: "u", fingerprint: FP_B, changed_at: null, definition: { description: "Search" } },
      ],
    };
    expect(one(m, "u", policy(), [described]).description).toBe("Search");
    expect(one(m, "u", policy(), [snap({ u: {} })]).description).toBeUndefined();
  });
  it("approved with the live fingerprint: available", () => {
    expect(one(m, "u", policy([["u", FP_A]]), [snap({ u: {} })])).toMatchObject({
      status: "available",
      origin: "approved",
      modified: false,
    });
  });
  it("approved under another fingerprint only: pending, modified", () => {
    expect(one(m, "u", policy([["u", FP_B]]), [snap({ u: {} })])).toMatchObject({
      status: "pending",
      origin: "approved",
      modified: true,
    });
  });
  it("several approved fingerprints: any snapshot matching one is enough", () => {
    const p = policy([
      ["u", FP_B],
      ["u", FP_A],
    ]);
    expect(
      one(m, "u", p, [snap({ u: { fp: FP_B } }), snap({ u: { fp: "c".repeat(64) } })]).status,
    ).toBe("available");
    expect(
      one(m, "u", policy([["u", FP_B]]), [
        snap({ u: { fp: "c".repeat(64) } }),
        snap({ u: { fp: FP_B } }),
      ]).status,
    ).toBe("available");
  });
  it("approved but absent from every snapshot: missing; no snapshot: available", () => {
    expect(one(m, "u", policy([["u", FP_A]]), [snap({ d: {} })]).status).toBe("missing");
    expect(one(m, "u", policy([["u", FP_A]]), []).status).toBe("available");
    expect(one(m, "u", policy([["u", FP_A]]), [snap({ d: {} }, true)]).status).toBe("available");
  });
  it("approved tool: modified is a listed fingerprint nobody approved, not changed_at", () => {
    expect(one(m, "u", policy([["u", FP_A]]), [snap({ u: { changed: true } })]).modified).toBe(
      false,
    );
    expect(
      one(m, "u", policy([["u", FP_A]]), [snap({ u: {} }), snap({ u: { fp: FP_B } })]),
    ).toMatchObject({ status: "available", modified: true });
  });
  it("one connection listing a definition nobody approved: pending for the organization, usable through the other", () => {
    const listings = [snap({ u: {} }), snap({ u: { fp: FP_B } })];
    for (const snapshots of [listings, listings.toReversed()]) {
      expect(one(m, "u", policy([["u", FP_A]]), snapshots)).toMatchObject({
        status: "available",
        organization_status: "pending",
        // Lifting a block makes it callable again: the review is not the way back.
        unblocked_status: "available",
      });
    }
    const approvals: [string, string][] = [
      ["u", FP_A],
      ["u", FP_B],
    ];
    expect(one(m, "u", policy(approvals), listings).organization_status).toBe("available");
    expect(one(m, "u", policy([["u", FP_A]], ["u"]), listings)).toMatchObject({
      status: "blocked",
      organization_status: "pending",
    });
    expect(one(m, "u", policy([["u", FP_A]], [], ["u"]), listings).organization_status).toBe(
      "blocked",
    );
  });
  it("a listing without the tool, or of a declared tool holding no approval, waits for nobody", () => {
    expect(
      one(m, "u", policy([["u", FP_A]]), [snap({ u: {} }), snap({ d: {} })]).organization_status,
    ).toBe("available");
    expect(
      one(m, "d", policy(), [snap({ d: {} }), snap({ d: { fp: FP_B, changed: true } })]),
    ).toMatchObject({ organization_status: "available", modified: true });
  });
  it("an approved definition the server no longer lists leaves the tool pending", () => {
    expect(one(m, "u", policy([["u", FP_B]]), [snap({ u: {} })]).status).toBe("pending");
  });
  it("judges a tool's approvals bounded as the spawn spec and tools/call read them", () => {
    // Newest first, as the policy read gives them: the listed definition is the 33rd.
    const approvals: [string, string][] = [
      ...fillerApprovals("u", MAX_APPROVED_FINGERPRINTS_PER_TOOL).map((row): [string, string] => [
        row.toolName,
        row.fingerprint,
      ]),
      ["u", FP_A],
    ];
    expect(one(m, "u", policy(approvals), [snap({ u: {} })]).status).toBe("pending");
    expect(one(m, "u", policy(approvals.slice(1)), [snap({ u: {} })]).status).toBe("available");
  });
  it("says what the tool is once every block is lifted: to review, or runnable again", () => {
    const listed = [snap({ x: {}, d: {} })];
    const unblocked = (p: ReturnType<typeof policy>, name = "x") => one(m, name, p, listed);
    expect(unblocked(policy([], ["x"], ["x"]))).toMatchObject({
      status: "blocked",
      unblocked_status: "pending",
    });
    expect(unblocked(policy([["x", FP_A]], ["x"])).unblocked_status).toBe("available");
    expect(unblocked(policy([["x", FP_B]], [], ["x"])).unblocked_status).toBe("pending");
    expect(unblocked(policy([], ["d"]), "d").unblocked_status).toBe("available");
  });
  it("blocked wins over approval", () => {
    expect(one(m, "u", policy([["u", FP_A]], ["u"]), [snap({ u: {} })]).status).toBe("blocked");
  });
});

describe("resolveEffectiveToolCatalog — hidden tools", () => {
  const hiddenManifest = (open: boolean) => manifest({ declared: ["d"], open, hidden: ["h"] });
  it("never listed nor approved, closed or open catalog", () => {
    for (const open of [false, true]) {
      const hidden = hiddenManifest(open);
      const names = resolveEffectiveToolCatalog({
        integration: hidden,
        policy: judgeToolSpacePolicy(policy([["h", FP_A]]), hidden),
        snapshots: [snap({ d: {}, h: {}, u: {} })],
      }).map((e) => e.name);
      expect(names).toEqual(["d", "u"]);
    }
  });
});

describe("resolveEffectiveToolCatalog — open catalog and ordering", () => {
  it("listed undeclared tools are available, origin listed", () => {
    expect(
      one(manifest({ declared: ["d"], open: true }), "u", policy(), [snap({ u: {} })]),
    ).toMatchObject({
      status: "available",
      origin: "listed",
    });
  });
  it("a pinned tool of an open catalog runs only at an approved definition", () => {
    const open = manifest({ declared: ["d"], open: true });
    expect(one(open, "u", policy([["u", FP_B]]), [snap({ u: {} })])).toMatchObject({
      status: "pending",
      origin: "approved",
      modified: true,
    });
    expect(one(open, "u", policy([["u", FP_A]]), [snap({ u: {} })]).status).toBe("available");
    expect(one(open, "d", policy([["d", FP_B]]), [snap({ d: {} })]).status).toBe("pending");
  });
  it("no approval stored: declared and open-catalog tools are judged as before", () => {
    const open = manifest({ declared: ["d"], open: true });
    const closed = manifest({ declared: ["d"] });
    const listed = [snap({ d: { changed: true }, u: { fp: FP_B } })];
    const none = policy();
    expect(one(open, "d", none, listed)).toMatchObject({ status: "available", modified: true });
    expect(one(open, "u", none, listed)).toMatchObject({ status: "available", modified: false });
    expect(one(closed, "d", none, listed)).toMatchObject({ status: "available", modified: true });
    expect(one(closed, "u", none, listed)).toMatchObject({ status: "pending", modified: false });
  });
  it("a local integration is judged on what it declares, whatever a listing holds", () => {
    const m = manifest({ declared: ["d", "gone"] });
    const local = { ...m, source: { kind: "local" } } as unknown as IntegrationManifest;
    const catalog = resolveEffectiveToolCatalog({
      integration: local,
      policy: policy([["d", FP_B]]),
      snapshots: [snap({ d: { changed: true }, u: {} })],
    });
    expect(catalog.map(({ name, status, modified }) => [name, status, modified])).toEqual([
      ["d", "available", false],
      ["gone", "available", false],
    ]);
  });
  it("blocking applies on an open catalog", () => {
    expect(one(manifest({ open: true }), "u", policy([], ["u"]), [snap({ u: {} })]).status).toBe(
      "blocked",
    );
  });
  it("declared first in catalog order, then the rest by name", () => {
    const ordered = manifest({ declared: ["z", "a"] });
    const names = resolveEffectiveToolCatalog({
      integration: ordered,
      policy: judgeToolSpacePolicy(policy([["m", FP_A]]), ordered),
      snapshots: [snap({ z: {}, a: {}, q: {}, b: {} })],
    }).map((e) => e.name);
    expect(names).toEqual(["z", "a", "b", "m", "q"]);
  });
});

describe("namedToolSelection", () => {
  const closed = manifest({ declared: ["d"] });
  const p = policy(
    [
      ["u", FP_A],
      ["blocked", FP_A],
    ],
    ["blocked"],
  );
  it("names an explicit selection as written", () => {
    expect(namedToolSelection(closed, ["x", "d"], p)).toEqual(["x", "d"]);
    expect(namedToolSelection(closed, undefined, p)).toEqual([]);
  });
  it("a wildcard on a closed remote catalog names the declared and the approved unblocked tools", () => {
    expect(namedToolSelection(closed, "*", p)).toEqual(["d", "u"]);
  });
  it("a pinned declared tool is named once", () => {
    const pinned = policy([
      ["d", FP_A],
      ["u", FP_A],
    ]);
    expect(namedToolSelection(closed, "*", pinned)).toEqual(["d", "u"]);
  });
  it("a wildcard on an open catalog or a non-remote source names none", () => {
    expect(namedToolSelection(manifest({ open: true }), "*", p)).toEqual([]);
    const local = { ...closed, source: { kind: "none" } } as unknown as IntegrationManifest;
    expect(namedToolSelection(local, "*", p)).toEqual([]);
  });
  it("a wildcard on Appstrate's own integration leaves out what is only given by name", () => {
    const selected = namedToolSelection(platformManifest as IntegrationManifest, "*", policy());
    expect(selected).toContain("note");
    for (const name of ["ask_user", "invoke_operation"]) expect(selected).not.toContain(name);
    expect(platformManifest.default_tools).not.toContain("ask_user");
  });
});

describe("allApprovedToolNames and unblockedApprovedToolNames", () => {
  const p = policy(
    [
      ["u", FP_A],
      ["u", FP_B],
      ["v", FP_A],
    ],
    ["v"],
  );
  it("allApprovedToolNames keeps blocked names, unblockedApprovedToolNames drops them", () => {
    expect([...allApprovedToolNames(p)]).toEqual(["u", "v"]);
    expect([...unblockedApprovedToolNames(p)]).toEqual(["u"]);
  });
});
