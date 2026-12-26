// SPDX-License-Identifier: Apache-2.0

/**
 * Who answers the question a run asked: the truth table of `helpers/asking-runs.ts`, one line
 * per way a run is launched, one column per launch that would continue it. The doors are held to the
 * same table in `integration/routes/run-answer-doors.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import {
  expectedAnswerer,
  mayAnswer,
  type AskingRun,
  type Continuer,
} from "../../src/services/run-answer.ts";
import { ASKING_LINES, type AskingLine } from "../helpers/asking-runs.ts";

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
  originRunId: null,
  rootRunId: null,
  parentExchange: null,
};

/** Who may answer each line. */
const ALLOWED: Record<keyof typeof ASKING_LINES, (keyof typeof CONTINUERS)[]> = {
  person: ["person", "message", "otherMessage"],
  endUser: ["endUser"],
  outsideTree: ["person", "message", "otherMessage"],
  // Whether the actor of that run reads the child is the door's own rule (`continuesRun`).
  child: ["parent", "parentOfColleague"],
  orphan: ["person", "message", "otherMessage"],
  chat: ["message"],
  message: [],
  nobody: [],
};

describe("who answers a run that asked", () => {
  for (const [name, line] of Object.entries<AskingLine>(ASKING_LINES)) {
    const asking = { ...run, ...line.run };
    const allowed = ALLOWED[name as keyof typeof ALLOWED];

    it(`${line.asking}: expects ${line.expected ?? "nobody"}`, () => {
      expect(expectedAnswerer(asking)).toBe(line.expected);
    });

    it(`${line.asking}: takes ${allowed.join(", ") || "none"}`, () => {
      const taken = Object.entries(CONTINUERS)
        .filter(([, by]) => mayAnswer(asking, by))
        .map(([by]) => by);
      expect<string[]>(taken).toEqual(allowed);
    });
  }
});
