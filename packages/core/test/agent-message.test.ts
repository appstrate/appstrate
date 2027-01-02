// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  AGENT_MESSAGE_MAX_BYTES,
  REPORTED_MESSAGE_WEIGHT,
  findInvalidInteractionMeta,
  findUnknownInteractionMembers,
  isBlankMessage,
  judgeMessage,
  launchMessageSchema,
  readAgentMessage,
  sentMessage,
} from "../src/agent-message.ts";

const KEY = "dev.appstrate/interaction";
const agent = (interaction: unknown) => ({ _meta: { [KEY]: interaction } });

const FORM =
  'An agent that takes a message declares `{ "message": { "required": true, "attachments": true } }`, both optional.';

/** What a manifest may hold in place of an object. */
const NOT_OBJECTS = [true, 1, null, "x", ["x"]];

describe("readAgentMessage", () => {
  it("reads an agent that declares no message as null", () => {
    for (const manifest of [
      {},
      { _meta: {} },
      { _meta: { "com.example/chat": { message: {} } } },
      { input: { schema: { type: "object", properties: { message: { type: "string" } } } } },
      agent({}),
    ]) {
      expect(readAgentMessage(manifest)).toBeNull();
    }
  });

  it("reads what the agent declares, each member false when left out", () => {
    expect(readAgentMessage(agent({ message: {} }))).toEqual({
      required: false,
      attachments: false,
    });
    expect(readAgentMessage(agent({ message: { required: true } }))).toEqual({
      required: true,
      attachments: false,
    });
    expect(readAgentMessage(agent({ message: { required: false, attachments: true } }))).toEqual({
      required: false,
      attachments: true,
    });
  });

  it("gives no effect to a member it does not know", () => {
    expect(readAgentMessage(agent({ message: { require: true }, tone: "formal" }))).toEqual({
      required: false,
      attachments: false,
    });
  });

  it("reads a malformed manifest as null, at any depth", () => {
    for (const value of NOT_OBJECTS) {
      expect(readAgentMessage(value)).toBeNull();
      expect(readAgentMessage({ _meta: value })).toBeNull();
      expect(readAgentMessage(agent(value))).toBeNull();
      expect(readAgentMessage(agent({ message: value }))).toBeNull();
    }
    expect(readAgentMessage(agent({ message: { required: "yes" } }))).toBeNull();
    expect(readAgentMessage(undefined)).toBeNull();
  });
});

describe("findInvalidInteractionMeta", () => {
  it("accepts every declaration of a message, and an agent without one", () => {
    for (const manifest of [
      {},
      null,
      { _meta: { "com.example/chat": { message: true } } },
      agent({}),
      agent({ message: {} }),
      agent({ message: { required: true, attachments: false } }),
    ]) {
      expect(findInvalidInteractionMeta(manifest)).toEqual([]);
    }
  });

  it("refuses a member it knows with a value it cannot have, by its path", () => {
    expect(findInvalidInteractionMeta(agent({ message: { required: "yes" } }))).toEqual([
      {
        path: ["_meta", KEY, "message", "required"],
        message: `Invalid input: expected boolean, received string. ${FORM}`,
      },
    ]);
    for (const value of NOT_OBJECTS) {
      expect(findInvalidInteractionMeta(agent({ message: value })).map(({ path }) => path)).toEqual(
        [["_meta", KEY, "message"]],
      );
      expect(findInvalidInteractionMeta(agent(value)).map(({ path }) => path)).toEqual([
        ["_meta", KEY],
      ]);
    }
  });

  it("does not judge a member it does not know", () => {
    expect(findInvalidInteractionMeta(agent({ message: { require: true }, tone: 1 }))).toEqual([]);
  });
});

describe("findUnknownInteractionMembers", () => {
  it("finds none in what this version reads, nor in another vendor's extension", () => {
    for (const manifest of [
      {},
      null,
      { _meta: { "com.example/chat": { require: true } } },
      agent({ message: { required: true, attachments: true } }),
    ]) {
      expect(findUnknownInteractionMembers(manifest)).toEqual([]);
    }
  });

  it("finds each one, of the extension and of `message`, naming the members there are", () => {
    const [nested, own, ...rest] = findUnknownInteractionMembers(
      agent({ tone: { style: "formal" }, message: { require: true, required: true } }),
    );
    expect(rest).toEqual([]);
    expect(nested).toMatchObject({ path: ["_meta", KEY, "message", "require"], value: true });
    expect(nested!.message).toBe(
      `\`require\` is unknown here: \`message\` takes \`required\`, \`attachments\`. ${FORM}`,
    );
    expect(own).toMatchObject({ path: ["_meta", KEY, "tone"], value: { style: "formal" } });
    expect(own!.message).toBe(`\`tone\` is unknown here: \`${KEY}\` takes \`message\`. ${FORM}`);
  });

  it("finds them beside a known member whose value is wrong", () => {
    expect(
      findUnknownInteractionMembers(agent({ message: { required: "yes", require: true } })),
    ).toHaveLength(1);
  });

  it("finds none where there is no object to hold one", () => {
    for (const value of NOT_OBJECTS) {
      expect(findUnknownInteractionMembers(agent(value))).toEqual([]);
      expect(findUnknownInteractionMembers(agent({ message: value }))).toEqual([]);
    }
  });
});

describe("launchMessageSchema", () => {
  it("takes a text, files the platform holds, or both", () => {
    for (const message of [
      {},
      { text: "Compare these" },
      { files: ["upload://upl_12345678", "appfile://file_12345678"] },
      { text: "Compare these", files: ["upload://upl_12345678"] },
    ]) {
      expect(launchMessageSchema.parse(message)).toEqual(message);
    }
  });

  it("refuses a file given by its content or by another address, saying what to send", () => {
    for (const file of ["data:text/plain;base64,aGk=", "https://example.com/a.pdf", "file:///a"]) {
      const [issue, ...rest] = launchMessageSchema.safeParse({ files: ["upload://upl_1", file] })
        .error!.issues;
      expect(rest).toEqual([]);
      expect(issue!.path).toEqual(["files", 1]);
      expect(issue!.message).toMatch(/upload the file first.*`upload:\/\/`.*`appfile:\/\/`/);
    }
  });

  it("refuses any other member", () => {
    expect(launchMessageSchema.safeParse({ text: "Hi", attachments: [] }).success).toBe(false);
    expect(launchMessageSchema.safeParse("Hi").success).toBe(false);
  });
});

describe("isBlankMessage and sentMessage", () => {
  it("is blank with no file and nothing written: a launch then says nothing", () => {
    for (const message of [{}, { text: "" }, { text: " \n\t" }, { text: "", files: [] }]) {
      expect(isBlankMessage(message)).toBe(true);
      expect(sentMessage(message)).toBeUndefined();
    }
    expect(sentMessage(undefined)).toBeUndefined();
  });

  it("is not with a text, or with a file alone: a launch says it as it is", () => {
    for (const message of [
      { text: " a " },
      { files: ["upload://upl_12345678"] },
      { text: " ", files: ["upload://upl_12345678"] },
    ]) {
      expect(isBlankMessage(message)).toBe(false);
      expect(sentMessage(message)).toBe(message);
    }
  });
});

describe("judgeMessage", () => {
  const TEXT_ONLY = { required: false, attachments: false };
  const REQUIRED = { required: true, attachments: true };
  const text = { text: "Hi" };
  const file = { files: ["upload://upl_12345678"] };
  const blank = { text: "  ", files: [] };
  const history = [{ role: "user" as const, content: "Before" }];

  it("refuses a message, or a reported history, to an agent that takes none", () => {
    for (const newRequest of [true, false]) {
      for (const given of [{ message: text }, { message: file }, { history }]) {
        expect(judgeMessage({ declaration: null, newRequest, ...given })).toBe(
          "agent_takes_no_message",
        );
      }
      for (const given of [{}, { message: blank }, { history: [] }]) {
        expect(judgeMessage({ declaration: null, newRequest, ...given })).toBeNull();
      }
    }
  });

  it("refuses files to an agent that takes a text only, with or without a text", () => {
    for (const message of [file, { ...text, ...file }]) {
      expect(judgeMessage({ declaration: TEXT_ONLY, newRequest: true, message })).toBe(
        "agent_takes_no_attachment",
      );
    }
    expect(judgeMessage({ declaration: TEXT_ONLY, newRequest: true, message: text })).toBeNull();
    expect(judgeMessage({ declaration: REQUIRED, newRequest: true, message: file })).toBeNull();
  });

  it("asks a new request for the message the agent requires, never an answer", () => {
    for (const given of [{}, { message: {} }, { message: blank }, { history }]) {
      expect(judgeMessage({ declaration: REQUIRED, newRequest: true, ...given })).toBe(
        "message_required",
      );
      expect(judgeMessage({ declaration: REQUIRED, newRequest: false, ...given })).toBeNull();
      expect(judgeMessage({ declaration: TEXT_ONLY, newRequest: true, ...given })).toBeNull();
    }
  });

  it("bounds the UTF-8 text of the message and of the reported history together", () => {
    const judged = (written: string, ...reported: string[]) =>
      judgeMessage({
        declaration: REQUIRED,
        newRequest: true,
        message: { text: written },
        history: reported.map((content) => ({ role: "assistant", content })),
      });
    expect(AGENT_MESSAGE_MAX_BYTES).toBe(256 * 1024);
    expect(judged("a".repeat(AGENT_MESSAGE_MAX_BYTES))).toBeNull();
    expect(judged("a".repeat(AGENT_MESSAGE_MAX_BYTES + 1))).toBe("message_too_large");
    expect(judged("é".repeat(AGENT_MESSAGE_MAX_BYTES / 2))).toBeNull();
    expect(judged("é".repeat(AGENT_MESSAGE_MAX_BYTES / 2) + "a")).toBe("message_too_large");
    const left = AGENT_MESSAGE_MAX_BYTES - REPORTED_MESSAGE_WEIGHT;
    expect(judged("a", "a".repeat(left - 1))).toBeNull();
    expect(judged("a", "a".repeat(left))).toBe("message_too_large");
    // Without a text, an earlier message still has its weight.
    const empty = Array<string>(AGENT_MESSAGE_MAX_BYTES / REPORTED_MESSAGE_WEIGHT).fill("");
    expect(judged("a", ...empty.slice(1))).toBeNull();
    expect(judged("a", ...empty)).toBe("message_too_large");
    // What JSON would escape counts as it is written.
    expect(judged("\n".repeat(AGENT_MESSAGE_MAX_BYTES - 1) + '"')).toBeNull();
    // A blank message is none, whatever its length.
    expect(
      judgeMessage({
        declaration: TEXT_ONLY,
        newRequest: true,
        message: { text: " ".repeat(AGENT_MESSAGE_MAX_BYTES + 1) },
      }),
    ).toBeNull();
  });
});
