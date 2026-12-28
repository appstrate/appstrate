// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { connectionStatus } from "./integration-run-readiness";

/**
 * How a run of its agent finds an integration: inactive in the space, ready, to configure (the run
 * is refused), or unbound (the run starts without it).
 */
export function IntegrationStatusBadge({
  active,
  loading,
  entry,
}: {
  active: boolean;
  loading: boolean;
  /** The server's verdict on it, when there is one. */
  entry: Parameters<typeof connectionStatus>[0] | null | undefined;
}) {
  const { t } = useTranslation("agents");
  if (!active) {
    return <Badge variant="pending">{t("detail.connectionsTable.inactive")}</Badge>;
  }
  if (loading) {
    return <Badge variant="pending">{t("detail.connectionsTable.checking")}</Badge>;
  }
  // Settled without a verdict (a failed read, or none for this integration): no status to give,
  // and "checking" would never end.
  if (!entry) return <span className="text-muted-foreground text-xs">—</span>;
  const status = connectionStatus(entry);
  if (status === "ready") {
    return <Badge variant="success">{t("detail.connectionsTable.ready")}</Badge>;
  }
  return status === "required" ? (
    <Badge variant="warning">{t("detail.connectionsTable.required")}</Badge>
  ) : (
    <Badge variant="secondary">{t("detail.connectionsTable.unbound")}</Badge>
  );
}
