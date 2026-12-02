// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import type { ConnectionRequestCandidate } from "../../hooks/use-connection-requests";
import { CONNECTION_REQUEST_RECIPIENTS_MAX } from "../../lib/connection-request-body";
import { toggleCapped } from "../../lib/connection-set";

/** The members the server accepts as recipients, as plain boxes, capped at what one request holds. */
export function RecipientCheckboxList({
  idPrefix,
  members,
  value,
  onChange,
  ...aria
}: {
  /** Each box's id and test id read `<idPrefix>-<user id>`. */
  idPrefix: string;
  members: readonly ConnectionRequestCandidate[];
  value: string[];
  onChange: (next: string[]) => void;
} & Pick<ComponentProps<"div">, "aria-labelledby" | "aria-describedby">) {
  const { t } = useTranslation("settings");
  const atCap = value.length >= CONNECTION_REQUEST_RECIPIENTS_MAX;
  return (
    <div role="group" {...aria} className="flex flex-col gap-3">
      {members.map((member) => {
        const checked = value.includes(member.userId);
        const label = member.name || member.email;
        return (
          <CheckboxField
            key={member.userId}
            id={`${idPrefix}-${member.userId}`}
            data-testid={`${idPrefix}-${member.userId}`}
            label={label}
            description={member.email !== label ? member.email : undefined}
            checked={checked}
            disabled={!checked && atCap}
            onCheckedChange={() =>
              onChange(toggleCapped(value, member.userId, CONNECTION_REQUEST_RECIPIENTS_MAX))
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
