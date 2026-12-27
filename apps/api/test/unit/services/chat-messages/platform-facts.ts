// SPDX-License-Identifier: Apache-2.0

import type { PlatformFacts } from "../../../../src/services/chat-messages/prompt.ts";

/** What a builder's message tells: no space, no skill, no note. */
export const FACTS: PlatformFacts = {
  author: {
    user: { id: "u_1", name: "Ada", email: "" },
    org: { id: "org_1", name: "Acme", slug: "acme" },
    orgRole: "member",
  },
  conversation: { id: "chs_1", url: "https://app.example.com/o/org_1/s/spc_1/chat/chs_1" },
  restricted: false,
  spaces: [],
  permissions: ["agents:read", "mcp:invoke"],
  locale: "fr",
  details: "",
  contextWindow: 200_000,
  catalogue: [],
  skills: {
    always: new Set(),
    shown: [],
    shownNotices: [],
    cited: new Map(),
    injected: [],
    pins: {},
  },
  leftOut: new Map(),
  notes: [],
};
