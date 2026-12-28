// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Trash2, Plus } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { FormItem } from "@/components/app-ui/form-item";
import { Label } from "@appstrate/ui/components/label";
import { FormField } from "../form-field";
import { RowsEditor } from "../rows-editor";
import { StringListInput } from "../app-ui/string-list-input";
import { AUTH_TYPE_HTTP_PLACEMENTS } from "@appstrate/core/integration";
import {
  AUTH_TYPE_HTTP_DEFAULTS,
  HTTP_DELIVERY_PLACEMENTS,
} from "@appstrate/afps-shared/delivery-http";
import {
  changeAuthType,
  changeCredentialFields,
  getAuths,
  setAuths,
  emptyAuth,
  placeDelivery,
  unstoredDeliveryFields,
  AUTH_TYPES,
  type AuthState,
  type AuthType,
  type ScopeCatalogEntry,
} from "./utils";

interface AuthsSectionProps {
  manifest: Record<string, unknown>;
  onChange: (manifest: Record<string, unknown>) => void;
}

export function AuthsSection({ manifest, onChange }: AuthsSectionProps) {
  const { t } = useTranslation(["agents", "common", "settings"]);
  // Local row state preserves in-progress rows (e.g. a momentarily-empty key)
  // that setAuths drops from the manifest. Initialised once per mount; the tab
  // unmounts on switch, so an edit of `manifest.json` is picked up on remount.
  const [rows, setRows] = useState<AuthState[]>(() => getAuths(manifest));

  const commit = (next: AuthState[]) => {
    setRows(next);
    onChange(setAuths(manifest, next));
  };

  const updateAuth = (idx: number, patch: Partial<AuthState>) => {
    commit(rows.map((a, i) => (i === idx ? { ...a, ...patch } : a)));
  };

  const addAuth = () => {
    const existing = new Set(rows.map((a) => a.key));
    let key = "primary";
    let n = 2;
    while (existing.has(key)) key = `auth${n++}`;
    commit([...rows, emptyAuth(key)]);
  };

  const removeAuth = (idx: number) => commit(rows.filter((_, i) => i !== idx));

  return (
    <section className="flex max-w-2xl flex-col gap-5">
      <div className="flex items-center justify-end">
        <Button type="button" size="sm" variant="outline" onClick={addAuth}>
          <Plus />
          {t("common:btn.add")}
        </Button>
      </div>
      {rows.length === 0 && (
        <p className="text-muted-foreground text-sm">{t("integrationEditor.auths.empty")}</p>
      )}

      {rows.map((auth, idx) => (
        <div key={idx} className="border-border flex flex-col gap-3 rounded-md border p-3">
          <div className="flex items-center gap-2">
            <FormItem id={`auth-key-${idx}`} label={t("editor.fieldKeyLabel")} className="flex-1">
              <Input
                value={auth.key}
                onChange={(e) => updateAuth(idx, { key: e.target.value })}
                placeholder="primary"
                className="font-mono"
              />
            </FormItem>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="mt-7"
              onClick={() => removeAuth(idx)}
              title={t("btn.delete", { ns: "common" })}
            >
              <Trash2 className="text-destructive" />
            </Button>
          </div>

          <FormField
            id={`auth-type-${idx}`}
            label={t("log.filterType")}
            value={auth.type}
            onChange={(v) => updateAuth(idx, changeAuthType(auth, v as AuthType))}
            enumValues={[...AUTH_TYPES]}
            enumLabel={(v) => t(`settings:integration.auth.type.${v}`)}
          />

          <CheckboxField
            id={`auth-all-uris-${idx}`}
            label={t("integrationEditor.auths.allowAllUris")}
            checked={auth.allowAllUris}
            onCheckedChange={(c) => updateAuth(idx, { allowAllUris: Boolean(c) })}
          />

          {!auth.allowAllUris && (
            <StringListInput
              label={t("integrationEditor.auths.authorizedUris")}
              values={auth.authorizedUris}
              onChange={(authorizedUris) => updateAuth(idx, { authorizedUris })}
              placeholder="https://api.example.com/**"
              description={t("integrationEditor.auths.authorizedUrisDesc")}
            />
          )}

          {/* api_call tool opt-in (`_meta["dev.appstrate/api"].auths[key]`) */}
          <CheckboxField
            id={`auth-api-call-${idx}`}
            label={t("integrationEditor.auths.apiCall")}
            description={t("integrationEditor.auths.apiCallDesc")}
            checked={auth.apiCallEnabled}
            onCheckedChange={(c) => updateAuth(idx, { apiCallEnabled: Boolean(c) })}
            data-testid={`auth-api-call-${auth.key}`}
          />

          {/* Credential delivery (HTTP injection) */}
          {auth.type === "mtls" ? (
            <p className="text-muted-foreground text-xs">
              {t("integrationEditor.auths.mtlsDelivery")}
            </p>
          ) : (
            <DeliveryFields idx={idx} auth={auth} onChange={(patch) => updateAuth(idx, patch)} />
          )}

          {auth.type === "oauth2" ? (
            <div className="flex flex-col gap-3">
              <FormField
                id={`auth-authz-${idx}`}
                label={t("integrationEditor.auths.authorizationEndpoint")}
                type="url"
                value={auth.authorizationEndpoint}
                onChange={(v) => updateAuth(idx, { authorizationEndpoint: v })}
                placeholder="https://example.com/oauth/authorize"
              />
              <FormField
                id={`auth-token-${idx}`}
                label={t("integrationEditor.auths.tokenEndpoint")}
                type="url"
                value={auth.tokenEndpoint}
                onChange={(v) => updateAuth(idx, { tokenEndpoint: v })}
                placeholder="https://example.com/oauth/token"
              />
              <StringListInput
                label={t("integrationEditor.auths.requiredScopes")}
                values={auth.requiredScopes}
                onChange={(requiredScopes) => updateAuth(idx, { requiredScopes })}
                placeholder="read"
              />
              <ScopeCatalogEditor
                entries={auth.scopeCatalog}
                onChange={(scopeCatalog) => updateAuth(idx, { scopeCatalog })}
              />
            </div>
          ) : (
            <StringListInput
              label={t("integrationEditor.auths.credentialFields")}
              values={auth.credentialFields}
              onChange={(fields) => updateAuth(idx, changeCredentialFields(auth, fields))}
              placeholder="api_key"
              description={t("integrationEditor.auths.credentialFieldsDesc")}
            />
          )}
        </div>
      ))}
    </section>
  );
}

function DeliveryFields({
  idx,
  auth,
  onChange,
}: {
  idx: number;
  auth: AuthState;
  onChange: (patch: Partial<AuthState>) => void;
}) {
  const { t } = useTranslation(["agents"]);
  const inQuery = auth.deliveryPlacement === "query";
  // A stored placement the type refuses stays listed, so that it is seen and can be changed.
  const placements = new Set([...AUTH_TYPE_HTTP_PLACEMENTS[auth.type], auth.deliveryPlacement]);
  const placementLabels: Record<string, string> = {
    header: t("integrationEditor.auths.placement.header"),
    query: t("integrationEditor.auths.placement.query"),
  };
  const start = AUTH_TYPE_HTTP_DEFAULTS[auth.type];
  const example = start?.valueFrom.template ?? "{$credential.api_key}";
  const unstored = auth.deliveryName.trim() ? unstoredDeliveryFields(auth) : [];

  return (
    <div className="border-border flex flex-col gap-2 rounded border border-dashed p-2">
      <Label className="mb-0 text-xs uppercase">{t("integrationEditor.auths.delivery")}</Label>
      {placements.size > 1 && (
        <FormField
          id={`auth-delivery-placement-${idx}`}
          label={t("integrationEditor.auths.placement")}
          value={auth.deliveryPlacement}
          onChange={(v) => {
            const placement = HTTP_DELIVERY_PLACEMENTS.find((candidate) => candidate === v);
            if (placement) onChange(placeDelivery(auth, placement));
          }}
          enumValues={[...placements]}
          enumLabel={(v) => placementLabels[v] ?? v}
          description={t("integrationEditor.auths.placementDesc")}
        />
      )}
      <FormField
        id={`auth-delivery-name-${idx}`}
        label={t(
          inQuery ? "integrationEditor.auths.queryName" : "integrationEditor.auths.headerName",
        )}
        value={auth.deliveryName}
        onChange={(v) => onChange({ deliveryName: v })}
        placeholder={inQuery ? "api_key" : "Authorization"}
        description={t("integrationEditor.auths.deliveryNameDesc")}
      />
      <FormField
        id={`auth-delivery-prefix-${idx}`}
        label={t("integrationEditor.auths.deliveryPrefix")}
        value={auth.deliveryPrefix}
        onChange={(v) => onChange({ deliveryPrefix: v })}
        placeholder={inQuery ? undefined : start?.prefix || "Bearer "}
      />
      <FormField
        id={`auth-delivery-value-${idx}`}
        label={t("integrationEditor.auths.deliveryValue")}
        value={auth.deliveryValue}
        onChange={(v) => onChange({ deliveryValue: v })}
        placeholder={example}
        description={t("integrationEditor.auths.deliveryValueDesc", { example })}
      />
      {unstored.length > 0 && (
        <Alert variant="warning" size="sm" data-testid={`auth-delivery-unstored-${idx}`}>
          <AlertDescription>
            {t("integrationEditor.auths.deliveryUnstored", { fields: unstored.join(", ") })}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function ScopeCatalogEditor({
  entries,
  onChange,
}: {
  entries: ScopeCatalogEntry[];
  onChange: (entries: ScopeCatalogEntry[]) => void;
}) {
  const { t } = useTranslation(["agents", "common"]);

  return (
    <RowsEditor
      label={t("integrationEditor.auths.scopeCatalog")}
      rows={entries}
      onChange={onChange}
      newRow={{ value: "" }}
      addLabel={t("integrationEditor.auths.scopeAdd")}
      renderRow={(entry, update) => (
        <>
          <Input
            value={entry.value}
            onChange={(e) => update({ ...entry, value: e.target.value })}
            placeholder={t("integrationEditor.auths.scopeValue")}
            className="font-mono"
          />
          <Input
            value={entry.label ?? ""}
            onChange={(e) => update({ ...entry, label: e.target.value || undefined })}
            placeholder={t("integrationEditor.auths.scopeLabel")}
          />
        </>
      )}
    />
  );
}
