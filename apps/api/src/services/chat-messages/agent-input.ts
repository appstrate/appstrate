// SPDX-License-Identifier: Apache-2.0

/** What an agent's declared input asks of a call that sends it a message, and takes of its files. */

import {
  fileFieldLimits,
  fileMatchesAccept,
  fileRefusal,
  isFileField,
  type SchemaWrapper,
} from "@appstrate/core/form";
import { formatBytes } from "@appstrate/core/format";
import { resolvedInputDefaults, takesWords } from "@appstrate/core/input-resolution";
import { normalizeMime } from "@appstrate/core/mime";
import type { UserEntryBody } from "./user-entry.ts";

/** An agent's input as `GET /api/packages/agents/{scope}/{name}` serves it to a launcher. */
export type AgentInput = SchemaWrapper & {
  message_field?: string;
  locked_fields: string[];
  /** `sources` names every field a level gives, `values` only those the reader is shown. */
  in_force: { values: Record<string, unknown>; sources: Record<string, unknown> };
};

type FilePart = Extract<UserEntryBody["parts"][number], { type: "file" }>;

/** A file of the message the agent is not given, as the model reads it. */
export interface FileNotSent {
  file: string;
  reason: string;
}

/** The field a text sent to the agent goes to: the one it names, if that one takes words. */
export function textField(input: AgentInput): string | undefined {
  const field = input.message_field;
  return field !== undefined && takesWords(input, input, field) ? field : undefined;
}

/**
 * The fields besides `messageField` a launch would refuse to miss: required, and given a value by neither
 * the agent nor the space, `""` and `null` being none. A file field is not: the launch does not require
 * one. Nor is a field whose value the reader is not shown.
 */
export function otherRequiredFields(input: AgentInput, messageField: string): string[] {
  const { schema, locked_fields, in_force } = input;
  const given = resolvedInputDefaults(input, { values: in_force.values, locked_fields });
  return (schema.required ?? []).filter((field) => {
    const property = schema.properties?.[field];
    if (field === messageField || (property && isFileField(property))) return false;
    if (field in in_force.sources && !(field in in_force.values)) return false;
    return (given[field] ?? "") === "";
  });
}

/**
 * Put `files` in the agent's file field. It takes them when it is the agent's only one, the space
 * leaves it open, and their type, size and number suit it; the launch checks none of the three on
 * an `appfile://`. Each file is judged by itself, then those left go together or not at all: which
 * of too many to send is not for the platform to choose.
 */
export function placeFiles(
  input: AgentInput,
  files: readonly FilePart[],
): { values: Record<string, string | string[]>; notSent: FileNotSent[] } {
  const notSent: FileNotSent[] = [];
  const leaveOut = (left: readonly FilePart[], reason: string) => {
    for (const { name, uri } of left) notSent.push({ file: name ?? uri, reason });
    return { values: {}, notSent };
  };
  const [field, ...others] = Object.entries(input.schema.properties ?? {}).filter(([, prop]) =>
    isFileField(prop),
  );
  if (!field) return leaveOut(files, "the agent has no file field");
  const [key, prop] = field;
  if (others.length > 0) {
    const names = [key, ...others.map(([other]) => other)].map((name) => `\`${name}\``);
    return leaveOut(files, `the agent has several file fields (${names.join(", ")})`);
  }
  if (input.locked_fields.includes(key) || input.in_force.values[key] !== undefined) {
    return leaveOut(files, `the space sets the agent's file field \`${key}\``);
  }

  const { multiple, maxFiles, ...limits } = fileFieldLimits(prop, input.file_constraints?.[key]);
  const mediaType = fileMediaType(multiple ? [prop.items].flat()[0] : prop);
  const taken = files.filter((part) => {
    const file = {
      name: part.name ?? "",
      type: normalizeMime(part.mime_type),
      // Every file of a stored message has its size.
      size: part.size ?? 0,
    };
    const refusal = fileMatchesAccept(file, mediaType) ? fileRefusal(file, limits) : "type";
    if (refusal === "type") {
      const types = [mediaType, limits.accept].filter(Boolean).map((type) => `\`${type}\``);
      leaveOut([part], `\`${key}\` takes ${types.join(" and ")} only`);
    } else if (refusal === "size") {
      leaveOut([part], `it is over the ${formatBytes(limits.maxSize!)} \`${key}\` takes`);
    }
    return refusal === undefined;
  });
  const most = multiple ? maxFiles : 1;
  if (most !== undefined && taken.length > most) {
    return leaveOut(taken, `\`${key}\` takes ${most} at most, and ${taken.length} are attached`);
  }
  if (taken.length === 0) return { values: {}, notSent };
  const uris = taken.map(({ uri }) => uri);
  return { values: { [key]: multiple ? uris : uris[0]! }, notSent };
}

/** The media type a file node declares, as an `accept`: empty when it takes any file. */
function fileMediaType(node: unknown): string {
  const { contentMediaType } = node as { contentMediaType?: unknown };
  const declared = typeof contentMediaType === "string" ? normalizeMime(contentMediaType) : "";
  // AFPS §5.2: how a field that takes any file type is declared.
  return declared === "application/octet-stream" ? "" : declared;
}
