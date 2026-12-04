// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { toolCallKindOf } from "../src/ui/call-kind.ts";
import { callKindOf } from "../src/ui/use-call-presentation.ts";

describe("toolCallKindOf", () => {
  it("classifies a connect kickoff by the integration its path names", () => {
    expect(
      toolCallKindOf("invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        path_params: { packageId: "@appstrate/gmail" },
      }),
    ).toEqual({ kind: "connect", packageId: "@appstrate/gmail" });
    expect(
      toolCallKindOf("invoke_operation", {
        operation_id: "initiateIntegrationOAuth",
        path_params: { packageId: "not a package id" },
      }),
    ).toBeUndefined();
  });

  it("classifies run launches and package creations by operation", () => {
    expect(toolCallKindOf("invoke_operation", { operation_id: "runAgent" })).toEqual({
      kind: "run_launch",
    });
    expect(toolCallKindOf("invoke_operation", { operation_id: "createSkill" })).toEqual({
      kind: "package_created",
      packageType: "skill",
    });
    expect(toolCallKindOf("invoke_operation", { operation_id: "listAgents" })).toBeUndefined();
    expect(toolCallKindOf("invoke_operation", undefined)).toBeUndefined();
  });

  it("classifies the tools whose name fixes the kind", () => {
    expect(toolCallKindOf("run_and_wait", undefined)).toEqual({ kind: "run_and_wait" });
    expect(toolCallKindOf("import_package_file", {})).toEqual({ kind: "package_imported" });
  });
});

describe("callKindOf", () => {
  const args = {
    operation_id: "initiateIntegrationConnect",
    path_params: { packageId: "@appstrate/gm" },
  };

  it("names no connect while the input streams", () => {
    const argsText = JSON.stringify(args).slice(0, -2);
    expect(callKindOf({ toolName: "invoke_operation", args, argsText })).toBeUndefined();
  });

  it("names the connect once the input is complete", () => {
    expect(
      callKindOf({ toolName: "invoke_operation", args, argsText: JSON.stringify(args) }),
    ).toEqual({ kind: "connect", packageId: "@appstrate/gm" });
  });

  it("names a kind given by the tool name alone while the input streams", () => {
    expect(callKindOf({ toolName: "run_and_wait", args: {}, argsText: '{"pa' })).toEqual({
      kind: "run_and_wait",
    });
  });
});
