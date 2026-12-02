// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import type { ConnectionRequestCandidate } from "../../hooks/use-connection-requests";
import { CONNECTION_REQUEST_RECIPIENTS_MAX } from "../../lib/connection-request-body";

/** The members the server accepts as recipients, as plain boxes, capped at what one request holds. */
export function RecipientCheckboxList({
  idPrefix,
  members,
  value,
  onChange,
  "aria-labelledby": labelledBy,
}: {
  /** Each box's id and test id read `<idPrefix>-<user id>`. */
  idPrefix: string;
  members: readonly ConnectionRequestCandidate[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  "aria-labelledby"?: string;
}) {
  const { t } = useTranslation("settings");
  const atCap = value.length >= CONNECTION_REQUEST_RECIPIENTS_MAX;
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-col gap-3">
      {members.map((member) => {
        const checked = value.includes(member.user_id);
        const label = member.name || member.email;
        return (
          <CheckboxField
            key={member.user_id}
            id={`${idPrefix}-${member.user_id}`}
            data-testid={`${idPrefix}-${member.user_id}`}
            label={label}
            description={member.email !== label ? member.email : undefined}
            checked={checked}
            disabled={!checked && atCap}
            onCheckedChange={() =>
              onChange(
                checked ? value.filter((id) => id !== member.user_id) : [...value, member.user_id],
              )
            }
          />
        );
      })}
      {atCap && members.some((m) => !value.includes(m.user_id)) && (
        <p className="text-muted-foreground text-xs">
          {t("integration.connectionRequests.recipientsMax", {
            max: CONNECTION_REQUEST_RECIPIENTS_MAX,
          })}
        </p>
      )}
    </div>
  );
}
