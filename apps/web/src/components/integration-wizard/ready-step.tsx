// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Button } from "@appstrate/ui/components/button";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";
import { usePermissions } from "../../hooks/use-permissions";
import { useStudioPath } from "../../hooks/use-scope";
import { packageListRest } from "../../lib/addresses";
import { agentCreationWithIntegrationPath } from "../../lib/creation-handoff";
import {
  noToolCallable,
  type ProxyConnectionStatus,
  type WizardToolsOutcome,
} from "../../lib/integration-wizard";
import { WizardSection } from "./wizard-section";

const READY_DESCRIPTION: Partial<Record<ProxyConnectionStatus, string>> = {
  not_required: "integrationWizard.ready.descriptionNoConnection",
  optional: "integrationWizard.ready.descriptionOptional",
};

const TOOLS_SENTENCE: Record<Exclude<WizardToolsOutcome["kind"], "decided">, string> = {
  unknown: "integrationWizard.ready.tools.unknown",
  open: "integrationWizard.ready.tools.open",
  reading: "integrationWizard.ready.tools.reading",
  readFailed: "integrationWizard.ready.tools.readFailed",
  unread: "integrationWizard.ready.tools.unread",
  none: "integrationWizard.ready.tools.none",
};

function ToolsOutcome({ outcome }: { outcome: WizardToolsOutcome }) {
  const { t } = useTranslation("agents");
  if (outcome.kind !== "decided") return <p>{t(TOOLS_SENTENCE[outcome.kind])}</p>;
  const { available, blocked, waiting } = outcome;
  const decided = [
    available > 0 && t("integrationWizard.ready.tools.available", { count: available }),
    blocked > 0 && t("integrationWizard.ready.tools.blocked", { count: blocked }),
  ].filter(Boolean);
  return (
    <>
      {decided.length > 0 && (
        <p>{t("integrationWizard.ready.tools.decided", { list: decided.join(", ") })}</p>
      )}
      {waiting > 0 && <p>{t("integrationWizard.ready.tools.waiting", { count: waiting })}</p>}
    </>
  );
}

export function ReadyStep({
  packageId,
  detail,
  tools,
  detailPath,
  toolsPath,
}: {
  packageId: string;
  detail: Pick<IntegrationDetailWire, "display_name" | "proxy_connection"> & {
    manifest: { version?: string };
  };
  tools: WizardToolsOutcome;
  detailPath: string;
  /** The sheet's « Outils » tab; `null` where the sheet does not open for the reader. */
  toolsPath: string | null;
}) {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const { can } = usePermissions();
  // An agent would have nothing to call: the tools come first.
  const toolsFirst = noToolCallable(tools);
  const openTools = toolsPath && (
    <Button
      variant={toolsFirst ? "default" : "outline"}
      render={<Link to={toolsPath} />}
      data-testid="integration-wizard-open-tools"
    >
      {t("integrationWizard.ready.openTools")}
    </Button>
  );
  return (
    <WizardSection
      title={t("integrationWizard.ready.title")}
      description={t(
        READY_DESCRIPTION[detail.proxy_connection.status] ?? "integrationWizard.ready.description",
        { name: detail.display_name, version: detail.manifest.version },
      )}
    >
      <div className="flex flex-col gap-1 text-sm" data-testid="integration-wizard-ready-tools">
        <ToolsOutcome outcome={tools} />
      </div>
      {detail.proxy_connection.status === "must_choose" && (
        <p className="text-muted-foreground text-sm">{t("integrationWizard.ready.mustChoose")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {toolsFirst && openTools}
        {/* The agent creation hand-off; it opens only for a caller who may create one. */}
        {can("agents:write") && (
          <Button
            variant={toolsFirst ? "outline" : "default"}
            render={
              <Link
                to={agentCreationWithIntegrationPath(studio(packageListRest("agent")), packageId)}
              />
            }
            data-testid="integration-wizard-use-in-agent"
          >
            {t("integrationWizard.ready.useInAgent")}
          </Button>
        )}
        {!toolsFirst && openTools}
        <Button variant="outline" render={<Link to={detailPath} />}>
          {t("integrationWizard.ready.open")}
        </Button>
      </div>
    </WizardSection>
  );
}
