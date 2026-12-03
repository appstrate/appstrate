// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { OptionSelect } from "@/components/app-ui/option-select";
import { SpaceName } from "../space-name";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { useSpaces } from "../../hooks/use-spaces";
import { requestScopeChange } from "../../hooks/use-unsaved-changes";
import type { SpaceEntry } from "../../hooks/use-space-entry";
import { spaceLabel } from "../../lib/space-label";
import { ORGANIZATION_LEVEL, settingsLevels } from "../../lib/settings-level";

/**
 * « Niveau », at the top of a two-level settings section: the organization's level, then the
 * spaces the package is configured in. It shows and drives the global state, holding none of its
 * own: the organization turns « Tous les espaces » on, a space leaves the mode in that space,
 * entered through the page's `enter` (`useAgentSpaceAction` / `useIntegrationSpaceAction`) so the
 * section redraws there with its data. Absent when there is nothing to choose.
 */
export function SettingsLevelSelect({
  spaceIds,
  permission,
  enter,
}: {
  /** The spaces the package is placed in. */
  spaceIds: readonly string[];
  /** What configuring the section asks of a space. */
  permission: string;
  enter: SpaceEntry;
}) {
  const { t } = useTranslation("settings");
  const labelId = useId();
  const { on, choose } = useOverviewMode();
  const { data: spaces } = useSpaces();
  const workingSpaceId = useCurrentSpaceId();
  const levels = settingsLevels({ spaces, spaceIds, permission, workingSpaceId, overview: on });
  if (!levels.offered) return null;

  const pick = (value: string) => {
    if (value === ORGANIZATION_LEVEL) return requestScopeChange(() => choose(true));
    if (value === workingSpaceId) return requestScopeChange(() => choose(false));
    enter.runIn(value, () => choose(false));
  };

  return (
    <div className="mb-6 flex min-h-8 flex-wrap items-center gap-2 text-sm">
      <span id={labelId} className="text-muted-foreground">
        {t("packageOrg.level.label")}
      </span>
      <OptionSelect
        value={levels.selected ?? undefined}
        onValueChange={pick}
        disabled={enter.entering}
        aria-labelledby={labelId}
        data-testid="settings-level-select"
        className="w-auto max-w-full min-w-40"
        leading={
          levels.organization
            ? [{ value: ORGANIZATION_LEVEL, label: t("packageOrg.level.organization") }]
            : undefined
        }
        options={levels.spaces.map((space) => ({
          value: space.id,
          label: <SpaceName space={space} />,
          textValue: spaceLabel(space, t),
        }))}
      />
    </div>
  );
}
