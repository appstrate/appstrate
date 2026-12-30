// SPDX-License-Identifier: Apache-2.0

import type { JSONSchemaObject } from "@appstrate/core/form";
import type { RequestedAgent } from "../../src/services/request-resolution.ts";

/** What a request is judged by, for an agent of which only the input matters. */
export function requestedAgent(schema: JSONSchemaObject): RequestedAgent {
  const id = "@acme/agent";
  return {
    agent: {
      id,
      manifest: {
        name: id,
        display_name: "Agent",
        version: "1.0.0",
        type: "agent",
        schema_version: "0.1",
        input: { schema: { ...schema } },
      },
    },
  };
}
