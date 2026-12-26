// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of the platform's own integration that act in Appstrate with the person's rights,
 * apart from its others: a run gets them on conditions no other tool has, and only when each is
 * selected by name.
 */

import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { useSpaces } from "../../hooks/use-spaces";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { appstrateTools } from "./appstrate-tools";
import { ToolChoice } from "./tool-choice";

export function AppstrateToolsField({
  catalog,
  selected,
  onToggle,
  homeSpaceId,
  spaceName,
}: {
  catalog: readonly ToolCatalogEntry[];
  selected: ReadonlySet<string>;
  onToggle: (name: string) => void;
  /** The agent's home space: only an agent of the reader's own personal space is given them. */
  homeSpaceId: string | null;
  spaceName: string | undefined;
}) {
  const { t } = useTranslation("settings");
  const { data: spaces } = useSpaces();
  const home = spaces?.find((space) => space.id === homeSpaceId);
  // Said once the listing answered: before, nothing tells whose space it is.
  const withoutEffect = spaces !== undefined && !(home && isOwnPersonalSpace(home));

  return (
    <FieldSet className="gap-2" data-testid="appstrate-tools">
      <FieldLegend className="sr-only">
        {t("agentEditor.integrations.appstrateTools.title")}
      </FieldLegend>
      <span aria-hidden className="text-xs font-semibold">
        {t("agentEditor.integrations.appstrateTools.title")}
      </span>
      <p className="text-muted-foreground text-[11px]">
        {t("agentEditor.integrations.appstrateTools.condition")}
      </p>
      {withoutEffect && (
        <p
          className="text-warning flex items-start gap-1.5 text-[11px]"
          data-testid="appstrate-tools-no-effect"
        >
          <AlertTriangle className="mt-px size-3 shrink-0" />
          {t("agentEditor.integrations.appstrateTools.noEffect")}
        </p>
      )}
      {appstrateTools(catalog).map((tool) => (
        <ToolChoice
          key={tool.name}
          tool={tool}
          label={
            <>
              {t(`agentEditor.integrations.appstrateTools.tool.${tool.name}.title`)}{" "}
              <span className="text-muted-foreground font-mono font-normal">({tool.name})</span>
            </>
          }
          description={t(`agentEditor.integrations.appstrateTools.tool.${tool.name}.description`)}
          checked={selected.has(tool.name)}
          onToggle={() => onToggle(tool.name)}
          spaceName={spaceName}
          testId={`appstrate-tool-${tool.name}`}
        />
      ))}
    </FieldSet>
  );
}
