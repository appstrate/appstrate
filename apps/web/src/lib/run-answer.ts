// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { EnrichedRun } from "@appstrate/shared-types";

/** Who gave the answer `run` opens on: the agent or the assistant that launched it, else the person. */
export function answeredBy(
  run: Pick<
    EnrichedRun,
    "origin_run_id" | "origin_run" | "origin_chat_session_id" | "user_name" | "end_user_name"
  >,
  t: TFunction,
): string | null {
  if (run.origin_run_id !== null) {
    const name = run.origin_run?.agent_name;
    return name
      ? t("run.answer.byAgent", { ns: "agents", name })
      : t("run.answer.byParent", { ns: "agents" });
  }
  if (run.origin_chat_session_id !== null) return t("run.answer.byAssistant", { ns: "agents" });
  const name = run.end_user_name ?? run.user_name;
  return name ? t("run.answer.by", { ns: "agents", name }) : null;
}
