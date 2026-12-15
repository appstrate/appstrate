// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { GovernanceLevel } from "@appstrate/shared-types";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";
import { connectionOptionLabel } from "../../lib/connection-set";

const directCallLabels = {
  ready: "integration.defaultConnection.direct.ready",
  must_choose: "integration.defaultConnection.direct.must_choose",
  needs_reconnection: "integration.defaultConnection.direct.needs_reconnection",
  none: "integration.defaultConnection.direct.none",
  not_permitted: "integration.defaultConnection.direct.not_permitted",
  default_unavailable: "integration.defaultConnection.direct.default_unavailable",
  unusable: "integration.defaultConnection.direct.unusable",
  proxy_closed: "integration.defaultConnection.direct.proxy_closed",
  optional: "integration.defaultConnection.direct.optional",
  not_required: "integration.defaultConnection.direct.not_required",
  not_published: "integration.defaultConnection.direct.not_published",
  inactive: "integration.defaultConnection.direct.inactive",
} as const satisfies Record<
  IntegrationDetailWire["proxy_connection"]["status"] | "inactive",
  string
>;

type DefaultConnectionDetail = Pick<IntegrationDetailWire, "auths" | "proxy_connection" | "active">;

/**
 * One line under the Connexions table, for every reader: the account a call naming none uses in
 * this space (`proxy_connection`), or why there is none. When the line speaks of the default in
 * force (an imposed account, a default that cannot bind) it names the level that stores it
 * (`defaultLevel`, the `level` of `GET /api/integrations/{packageId}/default`), and its link leads
 * where that level is set: the space's Configuration › Règles de connexion (`editHref`), or the
 * organization's in « Tous les espaces » (`organizationEditHref`); without one, no link.
 */
export function DefaultConnectionLine({
  detail,
  defaultLevel,
  editHref,
  organizationEditHref,
}: {
  detail: DefaultConnectionDetail;
  /** Where the default in force is stored; `null`/absent when none is, or it is unread. */
  defaultLevel?: GovernanceLevel | null;
  /** The space's connection rules, for whoever configures the integration in the space. */
  editHref?: string;
  /** The organization's connection rules, for whoever holds `org-integrations:configure`. */
  organizationEditHref?: string;
}) {
  const { t } = useTranslation("settings");
  const verdict = detail.proxy_connection;
  const selected = detail.auths
    .flatMap((auth) => auth.connections)
    .find((c) => c.id === verdict.connection_id);
  const status = detail.active ? verdict.status : "inactive";
  const imposedAccount = status === "ready" && !!selected && verdict.imposed;
  const byOrganization =
    defaultLevel === "organization" && (imposedAccount || status === "default_unavailable");
  const text =
    status === "ready" && selected
      ? t(
          !verdict.imposed
            ? "integration.defaultConnection.direct.account"
            : byOrganization
              ? "integration.defaultConnection.direct.organizationImposedAccount"
              : "integration.defaultConnection.direct.imposedAccount",
          { account: connectionOptionLabel(selected) },
        )
      : byOrganization
        ? t("integration.defaultConnection.direct.organizationDefaultUnavailable")
        : t(directCallLabels[status]);
  const href = byOrganization ? organizationEditHref : editHref;
  return (
    <p
      className="text-muted-foreground mt-4 flex flex-wrap items-baseline gap-x-2 text-sm"
      data-testid="default-connection-verdict"
    >
      <span>{text}</span>
      {href && (
        <Link
          to={href}
          className="text-primary hover:underline"
          data-testid={
            byOrganization ? "default-connection-edit-organization" : "default-connection-edit"
          }
        >
          {t(
            byOrganization
              ? "integration.defaultConnection.editOrganization"
              : "integration.defaultConnection.edit",
          )}
        </Link>
      )}
    </p>
  );
}
