// SPDX-License-Identifier: Apache-2.0

/**
 * The truth table of `services/run-answer.ts`: one line per way a run that asked was launched, and
 * whom it waits for. `unit/run-answer.test.ts` says who may answer each; the rule in SQL and the
 * notice are held to it in `integration/services/awaiting-answer.test.ts`.
 */

import type { AskingRun, ExpectedAnswerer } from "../../src/services/run-answer.ts";

export interface AskingLine {
  asking: string;
  run: Partial<AskingRun>;
  expected: ExpectedAnswerer | null;
}

export const ASKING_LINES = {
  person: {
    asking: "launched for a person, by hand, by a schedule or with a key",
    run: { userId: "person" },
    expected: "user",
  },
  endUser: {
    asking: "launched for an end-user",
    run: { endUserId: "person" },
    expected: "end_user",
  },
  outsideTree: {
    asking: "launched by a run outside a tree, through the platform's own tools",
    run: { userId: "person", originRunId: "parent", parentExchange: "exchange" },
    expected: "user",
  },
  child: {
    asking: "launched by a parent run",
    run: {
      userId: "person",
      originRunId: "parent",
      rootRunId: "root",
      parentExchange: "exchange",
    },
    expected: "run",
  },
  orphan: {
    asking: "launched by a parent run that was deleted",
    run: { userId: "person", rootRunId: "root" },
    expected: "user",
  },
  chat: {
    asking: "launched by a conversation",
    run: {
      userId: "person",
      originChatSessionId: "chat",
      originRunId: "message",
      parentExchange: "turn",
    },
    expected: "chat",
  },
  message: {
    asking: "a message of a conversation",
    run: { userId: "person", messageSessionId: "chat" },
    expected: "message",
  },
  nobody: { asking: "launched for nobody", run: {}, expected: null },
} satisfies Record<string, AskingLine>;
