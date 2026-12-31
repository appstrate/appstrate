// SPDX-License-Identifier: Apache-2.0

/**
 * What a refused launch is answered: the parameters it names, at a door that sends some and at one
 * that sends none, and what an answer brings too much of. Each refusal of a launch, over HTTP:
 * `integration/routes/run-message.test.ts` and `integration/routes/run-continued-request.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { messageRefusal } from "../../src/services/message-refusal.ts";
import type { RequestedAgent } from "../../src/services/request-resolution.ts";
import { requestedAgent } from "../helpers/requested-agent.ts";

const TEXT = { type: "string" } as const;
const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" } as const;
const FILES = { type: "array", items: FILE } as const;
const OPENS = { newRequest: true, continuesRun: false };
const ANSWERS = { newRequest: false, continuesRun: true };
const SAID = { ...OPENS, message: { text: "Hello" } };

/** An agent that requires each of `properties`, and takes a message when `message` declares one. */
const requiring = (
  properties: JSONSchemaObject["properties"],
  message?: Partial<AgentMessageDeclaration>,
): RequestedAgent => {
  const { agent } = requestedAgent({
    type: "object",
    properties,
    required: Object.keys(properties),
  });
  const _meta = message && { "dev.appstrate/interaction": { message } };
  return { agent: { ...agent, manifest: { ...agent.manifest, ...(_meta && { _meta }) } } };
};

describe("messageRefusal", () => {
  describe("of a message beside required parameters", () => {
    const fields = {
      byAuthor: { ...TEXT, default: "x" },
      bySpace: TEXT,
      document: FILE,
      empty: TEXT,
      missing: TEXT,
    };
    const requested = {
      ...requiring(fields, {}),
      settings: { values: { bySpace: "x" }, locked: ["bySpace", "empty"] },
    };
    const LOCKED =
      "Agent '@acme/agent' cannot start on a message alone. It requires `empty`, locked with no value in this space";

    it("names what no launch can give", () => {
      expect(messageRefusal(requested, SAID)).toMatchObject({
        status: 400,
        code: "agent_requires_parameters",
        param: "input",
        message: `${LOCKED}.`,
      });
    });

    it("names too, at a door that sends no parameter, what another launch can give", () => {
      expect(messageRefusal(requested, { ...SAID, sendsParameters: false })?.message).toBe(
        `${LOCKED}; and \`document\`, \`missing\`, with no default value, which only a launch that takes parameters ` +
          "can give (`input` of `POST /api/agents/{scope}/{name}/run`).",
      );
      const open = requiring({ missing: TEXT }, {});
      expect(messageRefusal(open, SAID)).toBeNull();
      expect(messageRefusal(open, { ...SAID, sendsParameters: false })?.code).toBe(
        "agent_requires_parameters",
      );
    });

    it("is none when each has a value", () => {
      const given = requiring({ byAuthor: { ...TEXT, default: "x" } }, {});
      expect(messageRefusal(given, { ...SAID, sendsParameters: false })).toBeNull();
    });

    it.each([
      ["a file", FILE],
      ["a list of files", FILES],
    ])("asks for %s where nobody can give it, unless the launch continues a run", (_, field) => {
      const open = requiring({ document: field }, { attachments: true });
      const locked = { ...open, settings: { values: {}, locked: ["document"] } };
      const attached = { ...SAID, message: { text: "Hello", files: ["appfile://file_1"] } };
      const code = "agent_requires_parameters";

      expect(messageRefusal(open, attached)).toBeNull();
      expect(messageRefusal(locked, attached)?.code).toBe(code);
      expect(messageRefusal(open, { ...attached, sendsParameters: false })?.code).toBe(code);
      for (const requested of [open, locked]) {
        const goesOn = { ...attached, continuesRun: true, sendsParameters: false };
        expect(messageRefusal(requested, goesOn)).toBeNull();
      }
    });

    it("is none without a message, nor for what goes on with a request", () => {
      const said = { sendsParameters: false, message: { text: "  \n" } };
      expect(messageRefusal(requested, { ...said, ...OPENS })).toBeNull();
      expect(messageRefusal(requested, { ...said, ...SAID, ...ANSWERS })).toBeNull();
    });
  });

  it("names an inline agent by what it is", () => {
    const { agent } = requiring({ topic: TEXT });
    const inline = { agent: { ...agent, id: "@inline/r-1" } };
    expect(messageRefusal(inline, SAID)?.message).toBe(
      "The inline agent takes no message. It is launched by its parameters, sent in `input` as a JSON object: `topic`.",
    );
  });

  it("asks for a message in the forms the agent and the door take", () => {
    const NEEDS = "Agent '@acme/agent' needs a message to start, with";
    const { agent } = requiring({}, { required: true, attachments: true });
    expect(messageRefusal({ agent }, OPENS)?.message).toBe(`${NEEDS} a text, files or both.`);
    expect(messageRefusal({ agent }, { ...OPENS, sendsFiles: false })?.message).toBe(
      `${NEEDS} a text.`,
    );
  });

  it("refuses to start an agent that takes no message by a door that sends nothing else", () => {
    const silent = requiring({ topic: TEXT });
    const blank = { ...OPENS, message: { text: " " } };
    expect(messageRefusal(silent, blank)).toBeNull();
    expect(messageRefusal(silent, { ...blank, sendsParameters: false })).toMatchObject({
      code: "agent_takes_no_message",
      message: expect.stringContaining("`topic`"),
    });
    // It goes on by the results of its calls.
    const results = { ...ANSWERS, sendsParameters: false };
    expect(messageRefusal(silent, results)).toBeNull();
    expect(messageRefusal(requiring({}), { ...blank, sendsParameters: false })?.message).toBe(
      "Agent '@acme/agent' takes no message. It has no parameter to send either: launch it with " +
        "`{}` as `input`.",
    );
  });

  it("asks an answer for no message, no parameter, and nothing it has to send again", () => {
    const taking = requiring({ topic: TEXT }, { required: true });
    const silent = requiring({ topic: TEXT, document: FILE });
    for (const requested of [taking, silent]) {
      expect(messageRefusal(requested, ANSWERS)).toBeNull();
      expect(messageRefusal(requested, { ...ANSWERS, input: {} })).toBeNull();
      expect(messageRefusal(requested, { ...ANSWERS, input: { topic: "x" } })).toMatchObject({
        status: 400,
        code: "answer_takes_no_parameters",
        param: "input",
      });
    }
    // The names of its parameters would have the caller send them.
    const files = { text: "Yes", files: ["appfile://file_1"] };
    expect(messageRefusal(silent, { ...ANSWERS, message: files })?.message).toBe(
      "Agent '@acme/agent' takes no message. Answer it by a reply alone " +
        "(`POST /api/runs/{id}/answer`), or by the outputs of its calls.",
    );
    expect(
      messageRefusal(requiring({ document: FILE }, {}), { ...ANSWERS, message: files })?.message,
    ).toBe(
      "Agent '@acme/agent' takes a text only, without files. Send the message without `files`.",
    );
  });
});
