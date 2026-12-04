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
});

describe("callKindOf", () => {
  const args = {
    operation_id: "initiateIntegrationConnect",
    path_params: { packageId: "@appstrate/gm" },
  };

  it("names no connect while the input streams", () => {
    expect(
      callKindOf({ toolName: "invoke_operation", args, inputStreaming: true }),
    ).toBeUndefined();
  });

  it("names the connect once the input is complete", () => {
    expect(callKindOf({ toolName: "invoke_operation", args, inputStreaming: false })).toEqual({
      kind: "connect",
      packageId: "@appstrate/gm",
    });
  });

  it("names no kind for a platform tool whose name alone fixes what it is", () => {
    expect(toolCallKindOf("run_and_wait", undefined)).toBeUndefined();
    expect(toolCallKindOf("import_package_file", {})).toBeUndefined();
  });
});
