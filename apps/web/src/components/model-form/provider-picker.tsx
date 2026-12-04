// SPDX-License-Identifier: Apache-2.0

/**
 * Which service a configuration is for. A service is one row whatever the number of ways to
 * connect it (`buildProviderPickerRows`): a service connectable by subscription carries a hint
 * (« Abonnement », or « Clé API ou abonnement »), and the connect step asks which.
 * The overridable entries collapse into one "custom endpoint" row (the "API type" question picks
 * among them), so the shown value is not always the `providerId` the form holds.
 */

import { useTranslation } from "react-i18next";
import { Server } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";
import { getProviderIcon } from "../icons";
import {
  buildProviderPickerRows,
  CUSTOM_ENDPOINT_ID,
  getProviderById,
  pickedProviderId,
} from "@/lib/provider-registry-helpers";
import type { ProviderRegistryEntry } from "../../hooks/use-model-provider-credentials";

export function ProviderPicker({
  id,
  registry,
  providerId,
  onChange,
}: {
  id?: string;
  /** The entries on offer. */
  registry: readonly ProviderRegistryEntry[];
  providerId: string;
  onChange: (providerId: string) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const overridable = getProviderById(providerId, registry)?.baseUrlOverridable === true;

  const rows = buildProviderPickerRows(registry);

  type Row = (typeof rows)[number];
  const rowValue = (row: Row) =>
    row.kind === "customEndpoint" ? CUSTOM_ENDPOINT_ID : row.entry.providerId;
  /** The hint stays out of the trigger (`items`): it helps to choose, not to remember what was. */
  const rowLabel = (row: Row, withHint: boolean) => {
    if (row.kind === "customEndpoint") {
      return (
        <span className="flex items-center gap-2">
          <Server className="size-4" />
          <span>{t("models.form.customEndpoint")}</span>
        </span>
      );
    }
    const Icon = getProviderIcon(row.entry);
    return (
      <span className="flex items-center gap-2">
        {Icon && <Icon className="size-4" />}
        <span>{row.entry.displayName}</span>
        {withHint && row.modes.includes("oauth2") && (
          <span className="text-muted-foreground ml-1 text-xs">
            {t(
              row.modes.includes("api_key")
                ? "models.form.connectModes.both"
                : "models.form.connectModes.subscription",
            )}
          </span>
        )}
      </span>
    );
  };
  const renderRow = (row: Row) => (
    <SelectItem key={rowValue(row)} value={rowValue(row)}>
      {rowLabel(row, true)}
    </SelectItem>
  );

  const group = (items: typeof rows, label: string) =>
    items.length > 0 && (
      <SelectGroup>
        <SelectLabel>{label}</SelectLabel>
        {items.map(renderRow)}
      </SelectGroup>
    );

  return (
    <Select
      value={overridable ? CUSTOM_ENDPOINT_ID : providerId}
      items={Object.fromEntries(rows.map((row) => [rowValue(row), rowLabel(row, false)]))}
      onValueChange={(picked) => onChange(pickedProviderId(picked, registry))}
    >
      <SelectTrigger id={id}>
        <SelectValue placeholder={t("models.form.providerPlaceholder")} />
      </SelectTrigger>
      <SelectContent>
        {group(
          rows.filter((row) => row.featured),
          t("models.form.modelGroupFeatured"),
        )}
        {group(
          rows.filter((row) => !row.featured),
          t("models.form.providerGroupOther"),
        )}
      </SelectContent>
    </Select>
  );
}
