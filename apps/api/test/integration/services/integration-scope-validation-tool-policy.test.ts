// SPDX-License-Identifier: Apache-2.0

/**
 * The space's approved tools count as known tool names when an agent's selection is validated,
 * but only the ones the policy still stands behind: an approval recorded before the manifest hid
 * the tool counts for nothing, nor does one the server's listing has moved past. A tool the server
 * moved past its approved definitions is refused as `tool_definition_changed`, declared or not, on
 * an open or a closed catalog; an unpinned declared tool never.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedProxyIntegration } from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  insertToolApprovals,
  policyTarget,
  snapshotTools,
  tool,
  toolFingerprint,
} from "../../helpers/tool-policy.ts";
import { validateAgentIntegrationSelections } from "../../../src/services/integration-scope-validation.ts";

const ID = "@acme/files";

const agent = (tools: string[]) => ({
  schema_version: "0.2",
  type: "agent",
  name: "@acme/agent",
  version: "0.1.0",
  display_name: "Agent",
  dependencies: { integrations: { [ID]: "^1.0.0" } },
  integrations_configuration: { [ID]: { tools } },
});

describe("validateAgentIntegrationSelections — approved tools", () => {
  let ctx: TestContext;

  /** The refusals of the selection's tool names, by code. */
  const toolRefusals = async () =>
    (
      await validateAgentIntegrationSelections({
        manifest: agent(["write_file"]),
        orgId: ctx.orgId,
        toolPolicySpaceId: ctx.defaultSpaceId,
      })
    )
      .map((error) => error.code)
      .filter((code) => code === "unknown_tool" || code === "tool_definition_changed");

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
  });

  const approveWrite = () =>
    insertToolApprovals(policyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: "a".repeat(64) },
    ]);

  it("knows an undeclared tool the space approved", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await approveWrite();
    expect(await toolRefusals()).toEqual([]);
  });

  it("does not know an approved tool the manifest has since hidden", async () => {
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({
        name: ID,
        tools_policy: { read_file: {}, write_file: {} },
      }),
      hidden_tools: ["write_file"],
    });
    await approveWrite();
    expect(await toolRefusals()).toEqual(["unknown_tool"]);
  });
  it("does not know an approved tool the server now lists at another definition", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await insertToolApprovals(policyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    await snapshotTools(policyTarget(ctx, ID), [
      tool("write_file", "Writes a file, then mails it."),
    ]);
    expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
  });

  it("knows an approved tool the server still lists at the approved definition", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
    );
    await insertToolApprovals(policyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    await snapshotTools(policyTarget(ctx, ID), [tool("write_file", "Writes a file.")]);
    expect(await toolRefusals()).toEqual([]);
  });

  it("refuses a pinned declared tool the server now lists at another definition, never an unpinned one", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: ID, tools_policy: { write_file: {} } }),
    );
    await snapshotTools(policyTarget(ctx, ID), [
      tool("write_file", "Writes a file, then mails it."),
    ]);
    expect(await toolRefusals()).toEqual([]);

    await insertToolApprovals(policyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
  });

  it("refuses a pinned tool the server moved past on an open catalog too", async () => {
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({ name: ID, tools_policy: { read_file: {} } }),
      allow_undeclared_tools: true,
    });
    await snapshotTools(policyTarget(ctx, ID), [
      tool("write_file", "Writes a file, then mails it."),
    ]);
    expect(await toolRefusals()).toEqual([]);

    await insertToolApprovals(policyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
    ]);
    expect(await toolRefusals()).toEqual(["tool_definition_changed"]);
  });
});
