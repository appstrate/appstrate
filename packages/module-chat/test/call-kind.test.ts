// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { toolCallKindOf } from "../src/ui/call-kind.ts";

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
