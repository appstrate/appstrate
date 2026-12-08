// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { ReachNarrowing } from "../lib/reach-narrowing";
import { ConfirmModal } from "./confirm-modal";

/** Up to this many spaces the confirmation names them; past it, only the count. */
const NAMED_UP_TO = 5;

/**
 * Asked before a save that takes reach away (`reachNarrowing`): how many team spaces and whether
 * the personal spaces lose it, the spaces named when there are few, then what the subject stops
 * doing there. Mounted by `useNarrowingGate`.
 */
export function ReachNarrowingConfirm({
  open,
  narrowing,
  consequence,
  note,
  spaceName,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  narrowing: ReachNarrowing;
  /** What the subject stops doing in the spaces it leaves. */
  consequence: string;
  /** A side effect particular to this subject. */
  note?: string;
  /** A team space's label. */
  spaceName: (spaceId: string) => string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  const count = narrowing.teamSpaceIds.length;
  const description =
    count > 0
      ? t(narrowing.personal ? "reach.narrowing.teamsAndPersonal" : "reach.narrowing.teams", {
          count,
        })
      : narrowing.personal
        ? t("reach.narrowing.personal")
        : t("reach.narrowing.defaultOnly");
  return (
    <ConfirmModal
      open={open}
      onClose={onCancel}
      onConfirm={onConfirm}
      title={t("reach.narrowing.title")}
      description={description}
      confirmLabel={t("reach.narrowing.confirm")}
    >
      {(count > 0 || narrowing.personal) && (
        <p className="text-muted-foreground text-sm" data-testid="reach-narrowing-consequence">
          {consequence}
        </p>
      )}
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
      {note && (
        <p className="text-muted-foreground text-sm" data-testid="reach-narrowing-note">
          {note}
        </p>
      )}
    </ConfirmModal>
  );
}
