// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { SubRunsSummary } from "@appstrate/shared-types";
import { describeSubRuns } from "../lib/sub-runs";
import { RunCountPill } from "./run-count-pill";

/** How many runs a run has below it; nothing without any. */
export function SubRunsPill({
  subRuns,
  compact = false,
  second = false,
}: {
  subRuns: SubRunsSummary | null;
  /** The figures alone until its container reaches 20rem, so that the name beside it keeps its room. */
  compact?: boolean;
  /** With `compact`: a `MessagesPill` follows it. */
  second?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (!subRuns) return null;
  return (
    <RunCountPill
      icon={GitBranch}
      counts={subRuns}
      words={describeSubRuns(subRuns, t)}
      beside={compact ? (second ? "second" : "short") : undefined}
    />
  );
}
