// SPDX-License-Identifier: Apache-2.0

/**
 * Who answers the question a run asked: the truth table of `services/run-answer.ts`, one line per
 * way a run is launched, one column per launch that would continue it. The doors are held to the
 * same table in `integration/routes/run-answer-doors.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import {
  expectedAnswerer,
  mayAnswer,
  type AskingRun,
  type Continuer,
  type ExpectedAnswerer,
} from "../../src/services/run-answer.ts";

const person = { type: "user", id: "person" } as const;
const colleague = { type: "user", id: "colleague" } as const;
const endUser = { type: "end_user", id: "person" } as const;
const otherEndUser = { type: "end_user", id: "other" } as const;

/** Each launch, by its actor and the run it comes from; a credential is not part of it. */
const CONTINUERS = {
  person: { actor: person, from: null },
  colleague: { actor: colleague, from: null },
  endUser: { actor: endUser, from: null },
  otherEndUser: { actor: otherEndUser, from: null },
  parent: { actor: person, from: { exchange: "exchange", messageSessionId: null } },
  parentOfColleague: { actor: colleague, from: { exchange: "exchange", messageSessionId: null } },
  unrelatedRun: { actor: person, from: { exchange: "elsewhere", messageSessionId: null } },
  message: { actor: person, from: { exchange: "turn", messageSessionId: "chat" } },
  otherMessage: { actor: person, from: { exchange: "turn", messageSessionId: "other-chat" } },
  messageOfColleague: { actor: colleague, from: { exchange: "turn", messageSessionId: "chat" } },
} satisfies Record<string, Continuer>;

const run: AskingRun = {
  userId: null,
  endUserId: null,
  messageSessionId: null,
  originChatSessionId: null,
  rootRunId: null,
  parentExchange: null,
};

interface Line {
  asking: string;
  run: Partial<AskingRun>;
  expected: ExpectedAnswerer | null;
  allowed: (keyof typeof CONTINUERS)[];
}

const TABLE: Line[] = [
  {
    asking: "launched for a person, by hand, by a schedule or with a key",
    run: { userId: "person" },
    expected: "user",
    allowed: ["person", "parent", "unrelatedRun", "message", "otherMessage"],
  },
  {
    asking: "launched for an end-user",
    run: { endUserId: "person" },
    expected: "end_user",
    allowed: ["endUser"],
  },
  {
    asking: "launched by a run outside a tree, through the platform's own tools",
    run: { userId: "person", parentExchange: "exchange" },
    expected: "user",
    allowed: ["person", "parent", "unrelatedRun", "message", "otherMessage"],
  },
  {
    asking: "launched by a parent run",
    run: { userId: "person", rootRunId: "root", parentExchange: "exchange" },
    expected: "run",
    // Whether the actor of that run reads the child is the door's own rule (`continuesRun`).
    allowed: ["parent", "parentOfColleague"],
  },
  {
    asking: "launched by a parent run that was deleted",
    run: { userId: "person", rootRunId: "root" },
    expected: "run",
    allowed: [],
  },
  {
    asking: "launched by a conversation",
    run: { userId: "person", originChatSessionId: "chat", parentExchange: "turn" },
    expected: "chat",
    allowed: ["message"],
  },
  {
    asking: "a message of a conversation",
    run: { userId: "person", messageSessionId: "chat" },
    expected: "message",
    allowed: [],
  },
  { asking: "launched for nobody", run: {}, expected: null, allowed: [] },
];

describe("who answers a run that asked", () => {
  for (const line of TABLE) {
    const asking = { ...run, ...line.run };

    it(`${line.asking}: expects ${line.expected ?? "nobody"}`, () => {
      expect(expectedAnswerer(asking)).toBe(line.expected);
    });

    it(`${line.asking}: takes ${line.allowed.join(", ") || "none"}`, () => {
      const allowed = Object.entries(CONTINUERS)
        .filter(([, by]) => mayAnswer(asking, by))
        .map(([name]) => name);
      expect(allowed).toEqual(line.allowed);
    });
  }
});
