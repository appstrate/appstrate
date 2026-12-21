// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { CornerLeftUp } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useRun } from "../../hooks/use-runs";
import { useRunPageHref } from "../../hooks/use-run-page-href";

/**
 * The run that launched this one with `start_run`, linked when its page opens for the reader.
 * A child runs in its parent's space, so the parent is read in the page's space.
 */
export function RunParentLink({ run }: { run: EnrichedRun }) {
  const parentId = run.root_run_id ? (run.origin_run_id ?? undefined) : undefined;
  const { data: parent } = useRun(parentId);
  if (!parent) return null;
  return <ParentLink parent={parent} />;
}

function ParentLink({ parent }: { parent: EnrichedRun }) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(parent);
  if (!href) return null;
  return (
    <Link
      to={href}
      className="text-muted-foreground hover:text-foreground inline-flex shrink-0 items-center gap-1 text-xs"
    >
      <CornerLeftUp size={12} aria-hidden />
      {t("runs.parentRun", { number: parent.runNumber })}
    </Link>
  );
}
