// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { EnrichedRun } from "@appstrate/shared-types";

/** Where the answer `run` opens on comes from: a chat, the agent that launched it, else the person. */
export function answeredBy(
  run: Pick<
    EnrichedRun,
    "origin_run_id" | "origin_run" | "origin_chat_session_id" | "user_name" | "end_user_name"
  >,
  t: TFunction,
): string | null {
  // In a chat, the assistant passes on what the person said, or answers on its own: the run says no more.
  if (run.origin_chat_session_id !== null) return t("run.answer.inChat", { ns: "agents" });
  if (run.origin_run_id !== null) {
    const name = run.origin_run?.agent_name;
    return name
      ? t("run.answer.byAgent", { ns: "agents", name })
      : t("run.answer.byParent", { ns: "agents" });
  }
  const name = run.end_user_name ?? run.user_name;
  return name ? t("run.answer.by", { ns: "agents", name }) : null;
}

/** Where the question of `run` has its answer, by a run its reader is not told of. */
export const answeredUnseen = (run: Pick<EnrichedRun, "of_assistant">, t: TFunction): string =>
  // Only the chat answers the assistant.
  t(run.of_assistant ? "run.answer.inChat" : "run.answer.unreadable", { ns: "agents" });
