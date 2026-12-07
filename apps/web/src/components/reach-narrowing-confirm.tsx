// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { ReachNarrowing } from "../lib/reach-narrowing";
import { ConfirmModal } from "./confirm-modal";

/** Up to this many spaces the confirmation names them; past it, only the count. */
const NAMED_UP_TO = 5;

/**
 * Asked before a save that takes reach away (`reachNarrowing`): how many team spaces and whether
 * the personal spaces lose it, the spaces named when there are few.
 */
export function ReachNarrowingConfirm({
  open,
  narrowing,
  spaceName,
  onConfirm,
  onCancel,
  pending,
}: {
  open: boolean;
  narrowing: ReachNarrowing;
  /** A team space's label. */
  spaceName: (spaceId: string) => string;
  onConfirm: () => void;
  onCancel: () => void;
  pending?: boolean;
}) {
  const { t } = useTranslation("settings");
  const count = narrowing.teamSpaceIds.length;
  const description =
    count > 0
      ? t(narrowing.personal ? "reach.narrowing.teamsAndPersonal" : "reach.narrowing.teams", {
          count,
        })
      : t("reach.narrowing.personal");
  return (
    <ConfirmModal
      open={open}
      onClose={onCancel}
      onConfirm={onConfirm}
      isPending={pending}
      title={t("reach.narrowing.title")}
      description={description}
      confirmLabel={t("reach.narrowing.confirm")}
    >
      <p className="text-muted-foreground text-sm" data-testid="reach-narrowing-schedules">
        {t("reach.narrowing.schedules")}
      </p>
      {count > 0 && count <= NAMED_UP_TO && (
        <ul
          className="text-muted-foreground list-disc pl-5 text-sm"
          data-testid="reach-narrowing-spaces"
        >
          {narrowing.teamSpaceIds.map((spaceId) => (
            <li key={spaceId}>{spaceName(spaceId)}</li>
          ))}
        </ul>
      )}
    </ConfirmModal>
  );
}
