// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's approved tools count as known tool names when an agent's selection is
 * validated, but only the ones the policy still stands behind: an approval recorded before the
 * manifest hid the tool counts for nothing, nor does one the server's listing has moved past. A
 * tool the server moved past its approved definitions is refused as `tool_definition_changed`,
 * declared or not, on an open or a closed catalog; a declared tool is pinned at its first listed
 * definition.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedProxyIntegration } from "../../helpers/credential-proxy-fixtures.ts";
import {
  agentSelectingTools,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import {
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  policyTarget,
  snapshotTools,
  tool,
  toolFingerprint,
} from "../../helpers/tool-policy.ts";
import { validateAgentIntegrationSelections } from "../../../src/services/integration-scope-validation.ts";

const ID = "@acme/files";

describe("validateAgentIntegrationSelections — approved tools", () => {
  let ctx: TestContext;

  /** The refusals of the selection's tool names, by code. */
  const toolRefusals = async () =>
    (
      await validateAgentIntegrationSelections({
        manifest: agentSelectingTools(ID, ["write_file"]),
        orgId: ctx.orgId,
      })
    )
      .map((error) => error.code)
      .filter((code) => code === "unknown_tool" || code === "tool_definition_changed");

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
  });

  const approveWrite = () =>
    insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: "a".repeat(64) },
    ]);

  it("knows an undeclared tool the organization approved", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await approveWrite();
    expect(await toolRefusals()).toEqual([]);
  });

  it("does not know an approved tool the manifest has since hidden", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        tools_policy: { read_file: {}, write_file: {} },
        hiddenTools: ["write_file"],
      }),
    );
    await approveWrite();
    expect(await toolRefusals()).toEqual(["unknown_tool"]);
  });
  it("does not know an approved tool the server now lists at another definition", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    await snapshotTools(orgPolicyTarget(ctx, ID), [
      tool("write_file", "Writes a file, then mails it."),
    ]);
    expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
  });

  it("judges the organization's approvals alone: a space's block hides no moved definition", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    await insertToolBlocks(policyTarget(ctx, ID), ["write_file"]);
    await snapshotTools(orgPolicyTarget(ctx, ID), [
      tool("write_file", "Writes a file, then mails it."),
    ]);
    expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
  });

  it("knows an approved tool the server still lists at the approved definition", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    await snapshotTools(orgPolicyTarget(ctx, ID), [tool("write_file", "Writes a file.")]);
    expect(await toolRefusals()).toEqual([]);
  });

  const pinnedCatalogs = [
    {
      title: "a pinned declared tool",
      manifest: remoteIntegrationManifest({ name: ID, tools_policy: { write_file: {} } }),
    },
    {
      title: "a pinned tool of an open catalog",
      manifest: remoteIntegrationManifest({
        name: ID,
        tools_policy: { read_file: {} },
        allowUndeclaredTools: true,
      }),
    },
  ];
  for (const { title, manifest } of pinnedCatalogs) {
    it(`refuses ${title} the server now lists at another definition`, async () => {
      await seedProxyIntegration(ctx, manifest);
      await insertToolApprovals(orgPolicyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
      ]);
      await snapshotTools(orgPolicyTarget(ctx, ID), [tool("write_file", "Writes a file.")]);
      expect(await toolRefusals()).toEqual([]);

      await snapshotTools(orgPolicyTarget(ctx, ID), [
        tool("write_file", "Writes a file, then mails it."),
      ]);
      expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
    });
  }
});
