// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { SubRunsSummary } from "@appstrate/shared-types";
import { describeSubRuns } from "../lib/sub-runs";
import { RunCountPill } from "./run-count-pill";

/** How many runs a run has below it; nothing without any. */
export function SubRunsPill({
  subRuns,
  beside,
}: {
  subRuns: SubRunsSummary | null;
  /** Beside a name, `second` when a `MessagesPill` follows it. */
  beside?: "short" | "second";
}) {
  const { t } = useTranslation("agents");
  if (!subRuns) return null;
  return (
    <RunCountPill
      icon={GitBranch}
      counts={subRuns}
      words={describeSubRuns(subRuns, t)}
      beside={beside}
    />
  );
}
