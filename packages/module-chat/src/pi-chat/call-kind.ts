// SPDX-License-Identifier: Apache-2.0

/**
 * What a platform tool call IS, decided once on the server from the tool's name and its
 * arguments, and stamped on the call (`providerMetadata.appstrate.callKind`). The thread picks its
 * components by that stamp, never by tool name or operation id.
 */

import type { AppstrateToolCallKind } from "@appstrate/core/chat-turn-metadata";
import type { PackageType } from "@appstrate/core/validation";
import { connectPackageIdOf, isConnectOperation } from "../connect-offer.ts";

/** Operation ids whose result launches a run the thread follows. */
const RUN_LAUNCH_OPS: ReadonlySet<string> = new Set(["runAgent", "runInline"]);

/** The create operation of each package type, as the MCP catalog names it. */
const CREATE_OPERATIONS: Readonly<Record<string, PackageType>> = {
  createAgent: "agent",
  createSkill: "skill",
  createIntegrationPackage: "integration",
};

/**
 * The kind of a call, or `undefined` for one the thread draws as a plain step. `input` is absent
 * while the arguments still stream: only a kind the tool's name alone fixes is known then.
 */
export function toolCallKindOf(
  toolName: string,
  input: Record<string, unknown> | undefined,
): AppstrateToolCallKind | undefined {
  if (toolName === "run_and_wait") return { kind: "run_and_wait" };
  if (toolName === "import_package_file") return { kind: "package_imported" };
  if (toolName !== "invoke_operation" || !input) return undefined;
  const operationId = input.operation_id;
  if (typeof operationId !== "string") return undefined;
  if (isConnectOperation(operationId)) {
    const packageId = connectPackageIdOf(input);
    return packageId ? { kind: "connect", packageId } : undefined;
  }
  if (RUN_LAUNCH_OPS.has(operationId)) return { kind: "run_launch" };
  const packageType = CREATE_OPERATIONS[operationId];
  return packageType ? { kind: "package_created", packageType } : undefined;
}
