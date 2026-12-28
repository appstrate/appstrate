// SPDX-License-Identifier: Apache-2.0

/**
 * The package a tool call created, read from its result: a type's create operation through
 * `invoke_operation`, or `import_package_file`.
 */

import { platformOwnName } from "@appstrate/core/integration";
import { packageTypeEnum, type PackageType } from "@appstrate/core/validation";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { callPhase } from "./call-outcome.ts";
import { unwrapToolResult } from "./tool-result.ts";
import type { ToolCallItem } from "./transcript-rows.ts";

/** The create operation of each package type, as the MCP catalog names it. */
const CREATE_OPERATIONS: Readonly<Record<string, PackageType>> = {
  createAgent: "agent",
  createSkill: "skill",
  createIntegrationPackage: "integration",
};

export interface CreatedPackage {
  packageId: string;
  type: PackageType;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** `invoke_operation`: a create operation's 201 body names the package by `id`. */
export function packageCreatedByOperation(
  operationId: string,
  unwrapped: unknown,
): CreatedPackage | null {
  const type = CREATE_OPERATIONS[operationId];
  if (!type) return null;
  const record = asRecordOrNull(unwrapped);
  const packageId = nonEmpty(asRecordOrNull(record?.body)?.id);
  return packageId ? { packageId, type } : null;
}

/** `import_package_file`: the bundle import names its root and the root's type. */
export function packageCreatedByImport(unwrapped: unknown): CreatedPackage | null {
  const record = asRecordOrNull(unwrapped);
  const packageId = nonEmpty(record?.root_package_id);
  const type = packageTypeEnum.safeParse(record?.root_type);
  return packageId && type.success ? { packageId, type: type.data } : null;
}

/** The package `item` created, once it did; `null` for any other call. */
export function packageCreatedBy(item: ToolCallItem): CreatedPackage | null {
  const tool = platformOwnName(item.name);
  if (tool !== "invoke_operation" && tool !== "import_package_file") return null;
  if (callPhase(item) !== "success") return null;
  const result = unwrapToolResult(item.response?.response);
  if (tool === "import_package_file") return packageCreatedByImport(result);
  const operation = asRecordOrNull(item.arguments)?.operation_id;
  return typeof operation === "string" ? packageCreatedByOperation(operation, result) : null;
}
