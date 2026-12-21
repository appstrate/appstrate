// SPDX-License-Identifier: Apache-2.0

/** What a read of the server may have left out, said on the « Outils » tab and in the wizard. */

import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";

export function SnapshotWithoutConnectionNote({ snapshot }: { snapshot?: ToolSnapshot }) {
  const { t } = useTranslation("agents");
  if (!snapshot?.readWithoutConnection) return null;
  return (
    <p
      className="text-muted-foreground text-xs"
      data-testid="integration-tool-snapshot-without-connection"
    >
      {t("integrationTools.strip.withoutConnection")}
    </p>
  );
}

export function SnapshotTruncatedNote({ snapshot }: { snapshot?: ToolSnapshot }) {
  const { t } = useTranslation("agents");
  if (!snapshot?.summary?.truncated) return null;
  return (
    <Alert
      variant="warning"
      size="sm"
      role="note"
      data-testid="integration-tool-snapshot-truncated"
    >
      <AlertDescription>{t("integrationTools.snapshot.truncated")}</AlertDescription>
    </Alert>
  );
}
