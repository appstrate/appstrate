// SPDX-License-Identifier: Apache-2.0

import type { NotificationItem } from "../lib/notification-row.ts";

type Kind = NotificationItem["type"];
type Of<K extends Kind> = Extract<NotificationItem, { type: K }>;

const agent = {
  packageId: "@acme/worker",
  type: "agent",
  display_name: "Worker",
  icon: null,
  color: null,
} as const;
const integration = { ...agent, packageId: "@acme/notes", type: "integration" } as const;
const notes = { ...integration, display_name: "Notes" } as const;
const run = { subject: agent, runId: "run_1" } as const;
const about = { subject: notes, runId: null } as const;
const integrationNamed = { packageId: "@acme/notes", integration_name: "Stamped" } as const;

const KINDS: { [K in Kind]: Pick<Of<K>, "subject" | "runId" | "payload"> } = {
  run_failed: {
    ...run,
    payload: { packageId: "@acme/worker", agent_name: "Stamped", status: "failed" },
  },
  run_input_required: {
    ...run,
    payload: {
      packageId: "@acme/worker",
      agent_name: "Stamped",
      question: "Quelle période ?",
      questions_count: 1,
    },
  },
  agent_message: {
    ...run,
    payload: {
      packageId: "@acme/worker",
      agent_name: "Stamped",
      title: "Factures prêtes",
      message: "12 factures attendent votre relecture.",
    },
  },
  credential_needs_reconnection: {
    ...about,
    payload: {
      ...integrationNamed,
      connection_id: "conn_1",
      label: "sam@notes.test",
      cause: "refresh_token_revoked",
    },
  },
  connection_scopes_requested: {
    ...about,
    payload: { ...integrationNamed, connection_id: "conn_1", label: "sam@notes.test" },
  },
  connection_requested: {
    ...about,
    payload: {
      ...integrationNamed,
      request_id: "6f1c0a52-0000-4000-8000-000000000001",
      auth_key: "google",
      scope_set_id: "6f1c0a52-0000-4000-8000-000000000002",
      scope_set_name: "Envoi",
      requested_by_name: "Alice",
    },
  },
  integration_tools_review: { ...about, payload: integrationNamed },
};

/** An unread notification of `type`, in `spc_a`, about « Worker » (an agent) or « Notes ». */
export function makeNotification<K extends Kind>(type: K, over: Partial<Of<K>> = {}): Of<K> {
  return {
    id: "ntf_1",
    spaceId: "spc_a",
    type,
    read_at: null,
    createdAt: "2026-09-10T10:00:00.000Z",
    ...KINDS[type],
    ...over,
  } as Of<K>;
}
