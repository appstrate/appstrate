// SPDX-License-Identifier: Apache-2.0

import { transcriptStreamRefusal } from "@appstrate/ui/transcript/use-transcript";
import { ApiError } from "../api/errors";
import i18n from "../i18n";
import { errorDetail } from "./mutation-error";

/**
 * What a read failure says under the panel's lead: a refused stream in the reader's words, a
 * refusal as the app words it; a failure without an answer (network) adds nothing to the lead.
 */
export function transcriptReadHint(error: unknown): string | null {
  if (transcriptStreamRefusal(error) !== null) return i18n.t("log.streamRefused", { ns: "agents" });
  return error instanceof ApiError ? errorDetail(error) : null;
}
