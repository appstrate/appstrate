// SPDX-License-Identifier: Apache-2.0

/**
 * What a refused message is answered: the parameters it names, at a door that sends some and at one
 * that sends none. Each refusal of a launch, over HTTP: `integration/routes/run-message.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { messageRefusal, parametersRefusal } from "../../src/services/message-refusal.ts";
import { requestedAgent } from "../helpers/requested-agent.ts";

const TEXT = { type: "string" } as const;
const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" } as const;

const requiring = (properties: JSONSchemaObject["properties"]) =>
  requestedAgent({ type: "object", properties, required: Object.keys(properties) });

describe("parametersRefusal", () => {
  const requested = {
    ...requiring({
      byAuthor: { ...TEXT, default: "x" },
      bySpace: TEXT,
      document: FILE,
      empty: TEXT,
      missing: TEXT,
    }),
    settings: { values: { bySpace: "x" }, locked: ["bySpace", "empty"] },
  };
  const LOCKED =
    "Agent '@acme/agent' cannot start on a message alone. It requires `empty`, locked with no value in this space";

  it("names what no launch can give", () => {
    expect(parametersRefusal(requested, { sendsParameters: true })).toMatchObject({
      status: 400,
      code: "agent_requires_parameters",
      param: "input",
      message: `${LOCKED}.`,
    });
  });

  it("names too, at a door that sends no parameter, what another launch can give", () => {
    expect(parametersRefusal(requested, { sendsParameters: false })?.message).toBe(
      `${LOCKED}; and \`missing\`, with no default value, which only a launch that takes parameters ` +
        "can give (`input` of `POST /api/agents/{scope}/{name}/run`).",
    );
    const open = requiring({ missing: TEXT });
    expect(parametersRefusal(open, { sendsParameters: true })).toBeNull();
    expect(parametersRefusal(open, { sendsParameters: false })).not.toBeNull();
  });

  it("is none when each has a value or is a file", () => {
    const given = requiring({ byAuthor: { ...TEXT, default: "x" }, document: FILE });
    expect(parametersRefusal(given, { sendsParameters: false })).toBeNull();
  });
});

describe("messageRefusal", () => {
  const said = { message: { text: "Hello" }, newRequest: true };

  it("names an inline agent by what it is, and no file of its context", () => {
    const { agent } = requiring({ topic: TEXT, _context_files: { type: "array", items: FILE } });
    const inline = {
      agent: { ...agent, id: "@inline/r-1" },
      injected: { _context_files: ["appfile://file_1"] },
    };
    expect(messageRefusal(inline, said)?.message).toBe(
      "The inline agent takes no message. It is launched by its parameters, sent in `input`: `topic`.",
    );
  });

  it("says that files may be the message, to an agent that takes some", () => {
    const { agent } = requiring({});
    const message = { required: true, attachments: true };
    const manifest = { ...agent.manifest, _meta: { "dev.appstrate/interaction": { message } } };
    expect(messageRefusal({ agent: { ...agent, manifest } }, { newRequest: true })?.message).toBe(
      "Agent '@acme/agent' needs a message to start: send `message`, with a `text`, `files` or both.",
    );
  });
});
