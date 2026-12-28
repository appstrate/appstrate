// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Plus, Settings2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { Button } from "@appstrate/ui/components/button";
import type { IntegrationDetailWire, IntegrationAuthStatus } from "../../hooks/use-integrations";
import { useInOwnPersonalSpace } from "../../hooks/use-current-space";
import { authMethodLabel } from "../../lib/integration-presentation";
import { emptyStateTestId } from "../../lib/menu-action";
import {
  TOOLBAR_ACTION,
  TOOLBAR_PHONE_HIDDEN,
  TOOLBAR_PHONE_ICON,
  TOOLBAR_PHONE_LABEL,
} from "../../lib/toolbar-button";
import { HeaderActionButton } from "../header-action-button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { connectableAuthKeys } from "./connectable-auth-keys";

export type AddProps = {
  packageId: string;
  detail: IntegrationDetailWire;
  onConfigure: (authKey?: string) => void;
  /** Setting up an auth method (`integrations:configure`). */
  canConfigure: boolean;
  /** Adding one's own connection (`integrations:connect`). */
  canConnect: boolean;
  /** Why adding one's own is refused here (an admin blocked personal connections). */
  blockedReason?: string;
};

/** Where the add action is drawn: the detail page's header, the connections list's own header, or its empty state. */
export type AddAppearance = "header" | "section" | "empty";

/** The page header keeps the bare test id: a lookup by id keeps one match. */
function testIdOf(appearance: AddAppearance, testId: string): string {
  if (appearance === "empty") return emptyStateTestId(testId);
  return appearance === "section" ? `${testId}-section` : testId;
}

/** What an add action starts: the caller's rights on the integration and its connect flow. */
export type AddConnectionFlow = AddProps & {
  connect: (auth: IntegrationAuthStatus) => void;
  noDefault: (auth: IntegrationAuthStatus) => boolean;
  isPending: boolean;
};

/** One add action of a flow, in the header's look or the empty list's; nothing without a flow. */
export function AddConnectionAction({
  flow,
  appearance,
}: {
  flow: AddConnectionFlow | null;
  appearance: AddAppearance;
}) {
  return flow ? <AddButton {...flow} appearance={appearance} /> : null;
}

/**
 * The add action's button in every state: a header deed (`HeaderActionButton`), its icon alone on a
 * phone; in an empty list, the outline button every empty state's way out has.
 */
function AddConnectionButton({
  appearance,
  icon,
  label,
  chevron = false,
  ...props
}: Omit<ComponentProps<typeof HeaderActionButton>, "children"> & {
  appearance: AddAppearance;
  icon: ReactNode;
  label: string;
  chevron?: boolean;
}) {
  if (appearance === "empty")
    return (
      <Button type="button" variant="outline" size="sm" {...props}>
        {icon}
        {label}
        {chevron && <ChevronDown />}
      </Button>
    );
  // The look of the connection requests' section header, the list's twin.
  if (appearance === "section")
    return (
      <Button type="button" variant="outline" className={TOOLBAR_ACTION} {...props}>
        {icon}
        {label}
        {chevron && <ChevronDown />}
      </Button>
    );
  return (
    <HeaderActionButton className={TOOLBAR_PHONE_ICON} {...props}>
      {icon}
      <span className={TOOLBAR_PHONE_LABEL}>{label}</span>
      {chevron && <ChevronDown className={TOOLBAR_PHONE_HIDDEN} />}
    </HeaderActionButton>
  );
}

function AddButton({
  detail,
  onConfigure,
  canConfigure,
  canConnect,
  blockedReason,
  connect,
  noDefault,
  isPending,
  appearance,
}: AddConnectionFlow & { appearance: AddAppearance }) {
  const { t } = useTranslation("settings");
  const allowed = connectableAuthKeys(detail.manifest, detail.auths);
  const label = t("integration.presentation.addConnection");
  const inPersonal = useInOwnPersonalSpace();
  // The button the server would refuse stays, dead, with the reason on it.
  const refused = (reason: string, testId: string) => (
    <DisabledReasonTooltip reason={reason}>
      <AddConnectionButton
        appearance={appearance}
        icon={<Plus />}
        label={label}
        disabled
        data-testid={testIdOf(appearance, testId)}
      />
    </DisabledReasonTooltip>
  );
  if (!detail.auths.length) return null;
  // Only oauth2 methods without a usable client: registering one is an administrator's act.
  if (!allowed.size && !canConfigure)
    return refused(
      t(inPersonal ? "integration.auth.noClientHintPersonal" : "integration.auth.noClientHint"),
      "no-oauth-client",
    );
  if (!allowed.size)
    return (
      <AddConnectionButton
        appearance={appearance}
        icon={<Settings2 />}
        label={t("integration.presentation.configureAuth")}
        onClick={() => onConfigure(detail.auths[0]?.auth_key)}
      />
    );
  if (blockedReason && canConnect) return refused(blockedReason, "connections-blocked-by-admin");
  // Each method offers what the caller may do with it: connect when it is
  // set up, set it up when it is not.
  const offered = detail.auths.filter((auth) =>
    allowed.has(auth.auth_key) ? canConnect : canConfigure,
  );
  if (!offered.length) return null;
  const noDefaultReason = t("integration.connection.addNoDefaultClient");
  if (detail.auths.length === 1 && noDefault(detail.auths[0]!))
    return refused(noDefaultReason, "no-default-oauth-client");
  if (detail.auths.length === 1)
    return (
      <AddConnectionButton
        appearance={appearance}
        icon={<Plus />}
        label={label}
        onClick={() => connect(detail.auths[0]!)}
        disabled={isPending}
      />
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <AddConnectionButton
            appearance={appearance}
            icon={<Plus />}
            label={label}
            chevron
            disabled={isPending}
          />
        }
      />
      <DropdownMenuContent align="end">
        {offered.map((auth) => (
          <DropdownMenuItem
            key={auth.auth_key}
            disabled={allowed.has(auth.auth_key) && noDefault(auth)}
            onClick={() =>
              allowed.has(auth.auth_key) ? connect(auth) : onConfigure(auth.auth_key)
            }
          >
            <div>
              <p>{authMethodLabel(auth, detail.auths, t(`integration.auth.type.${auth.type}`))}</p>
              {!allowed.has(auth.auth_key) ? (
                <p className="text-muted-foreground text-xs">
                  {t("integration.presentation.setupFirst")}
                </p>
              ) : (
                noDefault(auth) && (
                  <p className="text-muted-foreground text-xs">{noDefaultReason}</p>
                )
              )}
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
