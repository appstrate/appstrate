// SPDX-License-Identifier: Apache-2.0

/** The function tools of a request: the calling application's, which it executes itself. */

import { z } from "zod";
import { createAjv } from "@appstrate/core/ajv";
import type { ClientTool } from "@appstrate/core/client-tools";
import { getErrorMessage } from "@appstrate/core/errors";
import { RUN_OWN_TOOLS } from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { compileClientToolParameters } from "@appstrate/runner-pi/harness-tools";
import { invalidRequest } from "../../lib/errors.ts";
import { MAX_TOOL_DECLARATIONS_BYTES } from "../../lib/tool-limits.ts";

const MAX_TOOLS = 128;

/** The names the platform gives the tools of a run without an integration's namespace. */
const PLATFORM_NAMES: ReadonlySet<string> = new Set([...RUN_OWN_TOOLS, ASK_USER_TOOL_NAME]);

const functionToolSchema = z.strictObject({
  type: z.literal("function"),
  name: z
    .string()
    .regex(
      /^(?!.*__)[a-zA-Z0-9_-]{1,64}$/,
      "1 to 64 letters, digits, `-` and `_`, without `__`, which names an integration's tool",
    )
    .describe(
      "1 to 64 letters, digits, `-` and `_`, without `__`. Unique in the request, and not the name of a tool the platform gives an agent, whatever the case.",
    ),
  description: z.string().nullish().describe("What the tool does, for the model."),
  parameters: z
    .record(z.string(), z.unknown())
    .nullish()
    .describe(
      "The JSON Schema of the call's arguments, of type `object`. Null or absent: the tool takes none.",
    ),
  strict: z
    .boolean()
    .nullish()
    .describe("Given back as it was sent. The arguments are always validated."),
});

export const functionToolsSchema = z.array(functionToolSchema).max(MAX_TOOLS);

const META_SCHEMA = "https://json-schema.org/draft/2020-12/schema";
const ajv = createAjv({ allErrors: false });

/** Throws unless the run's loop can judge a call's arguments by `schema`. */
function assertJudges(schema: Record<string, unknown>): void {
  // The loop ignores a malformed keyword. A `$schema` of another draft is accepted: `schema` is
  // read as 2020-12 whatever it says.
  if (!ajv.validate(META_SCHEMA, schema)) {
    throw new Error(ajv.errorsText(ajv.errors, { dataVar: "" }));
  }
  compileClientToolParameters(schema);
}

const NO_ARGUMENTS = { type: "object", properties: {}, additionalProperties: false };

/** The tools as a run is given them, or the refusal of the first one it could not be. */
export function readTools(tools: z.output<typeof functionToolsSchema>): ClientTool[] {
  if (Buffer.byteLength(JSON.stringify(tools)) > MAX_TOOL_DECLARATIONS_BYTES) {
    throw invalidRequest(
      `\`tools\` are too large: ${MAX_TOOL_DECLARATIONS_BYTES / 1024} KiB at most, as JSON`,
      "tools",
    );
  }
  // Without case: a provider may give a call back under the first name that matches so.
  const taken = new Set<string>();
  return tools.map(({ name, description, parameters, strict }, position) => {
    const param = `tools[${position}]`;
    const key = name.toLowerCase();
    if (PLATFORM_NAMES.has(key) || taken.has(key)) {
      const reason = taken.has(key)
        ? "is declared twice"
        : "is the name of a tool the platform gives an agent";
      throw invalidRequest(`\`${param}.name\`: \`${name}\` ${reason}`, `${param}.name`);
    }
    taken.add(key);
    // Compiled as it is stored, which is how the run's loop reads it.
    const schema = toPgSafe(parameters ?? NO_ARGUMENTS);
    const refuse = (reason: string) =>
      invalidRequest(`\`${param}.parameters\`: ${reason}`, `${param}.parameters`);
    if (schema.type !== "object") throw refuse("a JSON Schema of type `object` is expected");
    try {
      assertJudges(schema);
    } catch (err) {
      throw refuse(getErrorMessage(err));
    }
    return {
      name,
      ...(description ? { description: toPgSafe(description) } : {}),
      parameters: schema,
      ...(typeof strict === "boolean" ? { strict } : {}),
    };
  });
}
