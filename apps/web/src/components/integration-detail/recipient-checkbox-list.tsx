// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import type { SpaceMemberObject } from "../../hooks/use-space-members";
import { CONNECTION_REQUEST_RECIPIENTS_MAX } from "../../lib/connection-request-body";
import { memberLabel } from "../../lib/members";

/** The members of the space a request can name, as plain boxes, capped at what one request holds. */
export function RecipientCheckboxList({
  idPrefix,
  members,
  value,
  onChange,
  "aria-labelledby": labelledBy,
}: {
  /** Each box's id and test id read `<idPrefix>-<user id>`. */
  idPrefix: string;
  members: readonly SpaceMemberObject[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  "aria-labelledby"?: string;
}) {
  const { t } = useTranslation("settings");
  const atCap = value.length >= CONNECTION_REQUEST_RECIPIENTS_MAX;
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-col gap-3">
      {members.map((member) => {
        const checked = value.includes(member.userId);
        return (
          <CheckboxField
            key={member.userId}
            id={`${idPrefix}-${member.userId}`}
            data-testid={`${idPrefix}-${member.userId}`}
            label={memberLabel(member)}
            description={
              member.email && member.email !== memberLabel(member) ? member.email : undefined
            }
            checked={checked}
            disabled={!checked && atCap}
            onCheckedChange={() =>
              onChange(
                checked ? value.filter((id) => id !== member.userId) : [...value, member.userId],
              )
            }
          />
        );
      })}
      {atCap && members.some((m) => !value.includes(m.userId)) && (
        <p className="text-muted-foreground text-xs">
          {t("integration.connectionRequests.recipientsMax", {
            max: CONNECTION_REQUEST_RECIPIENTS_MAX,
          })}
        </p>
      )}
    </div>
  );
}
