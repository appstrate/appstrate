// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CopyButton } from "@appstrate/ui/components/copy-button";

/** A package's id as a fact's value: on one line, cut with an ellipsis, and its copy button. */
export function PackageIdValue({ id }: { id: string }) {
  const { t } = useTranslation("agents");
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="min-w-0 truncate font-mono text-xs" title={id}>
        {id}
      </code>
      <CopyButton value={id} label={t("detail.copyId")} className="shrink-0" />
    </span>
  );
}
