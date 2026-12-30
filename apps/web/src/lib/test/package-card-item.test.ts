// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { AgentListIntegration, AgentListItem } from "@appstrate/shared-types";
import { agentCardItem } from "../package-card-item.ts";

const integration = (id: string, authenticated: boolean): AgentListIntegration => ({
  id,
  name: id,
  icon: null,
  required: false,
  authenticated,
});

const agent = (integrations: AgentListIntegration[]): AgentListItem => ({
  id: "@acme/agent",
  space_ids: ["spc_a"],
  home_space_id: "spc_a",
  icon: null,
  color: null,
  message_field: null,
  message: null,
  keywords: [],
  dependencies: { integrations: {} },
  integrations,
  running_runs: 0,
  unread_count: 0,
  published: true,
  is_assistant: false,
  type: "agent",
  scope: "@acme",
  source: "local",
  version: "1.0.0",
});

describe("agentCardItem", () => {
  it("stacks only the integrations that take a connection", () => {
    const item = agentCardItem(
      agent([integration("@appstrate/platform", false), integration("@appstrate/gmail", true)]),
    );
    expect(item.integrations?.map((i) => i.id)).toEqual(["@appstrate/gmail"]);
  });

  it("is made to be talked to when it takes a message, required or not", () => {
    const talks = (facts: Partial<AgentListItem>) =>
      agentCardItem({ ...agent([]), ...facts }).conversation;
    expect(talks({})).toBe(false);
    expect(talks({ message: { required: false, attachments: false } })).toBe(true);
    expect(talks({ message_field: "request" })).toBe(true);
  });

  it("carries the required integrations not active in the space, which refuse the launch", () => {
    const item = agentCardItem({
      ...agent([integration("@appstrate/gmail", true)]),
      inactive_required_integrations: ["@appstrate/gmail"],
    });
    expect(item.inactiveIntegrations).toEqual(["@appstrate/gmail"]);
  });
});
