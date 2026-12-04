// SPDX-License-Identifier: Apache-2.0

import type { PackageType } from "@appstrate/core/validation";
import { connectPackageIdOf, isConnectOperation } from "../connect-offer.ts";

/** What a platform tool call is, as the thread draws it; computed from the call's name and input. */
export type ToolCallKind =
  | { kind: "connect"; packageId: string }
  | { kind: "run_launch" }
  | { kind: "run_and_wait" }
  | { kind: "package_created"; packageType: PackageType }
  | { kind: "package_imported" };

const RUN_LAUNCH_OPS: ReadonlySet<string> = new Set(["runAgent", "runInline"]);

const CREATE_OPERATIONS: Readonly<Record<string, PackageType>> = {
  createAgent: "agent",
  createSkill: "skill",
  createIntegrationPackage: "integration",
};

/** The kind of a call, or `undefined` for one drawn as a plain step. */
export function toolCallKindOf(toolName: string, input: unknown): ToolCallKind | undefined {
  if (toolName === "run_and_wait") return { kind: "run_and_wait" };
  if (toolName === "import_package_file") return { kind: "package_imported" };
  if (toolName !== "invoke_operation" || typeof input !== "object" || !input) return undefined;
  const operationId = (input as { operation_id?: unknown }).operation_id;
  if (typeof operationId !== "string") return undefined;
  if (isConnectOperation(operationId)) {
    const packageId = connectPackageIdOf(input);
    return packageId ? { kind: "connect", packageId } : undefined;
  }
  if (RUN_LAUNCH_OPS.has(operationId)) return { kind: "run_launch" };
  const packageType = CREATE_OPERATIONS[operationId];
  return packageType ? { kind: "package_created", packageType } : undefined;
}
