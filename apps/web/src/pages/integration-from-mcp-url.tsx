// SPDX-License-Identifier: Apache-2.0

/**
 * Adding an integration from an MCP server URL, guided: analyse the address, review the proposal,
 * create the draft (activated here, nothing published), connect an account, publish once — the
 * draft's own version (1.0.0) — then decide on the server's tools, read right after the publish,
 * for the organization. No tool is declared. The only state carried across a reload is
 * `?package=<id>` once the package exists: every later step is read from the package (published
 * version, usable connection, tools still waiting).
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useSearchParams } from "react-router";
import { Button } from "@appstrate/ui/components/button";
import { $api } from "../api/client";
import { DetailBar } from "../components/detail-bar";
import { TextSkeleton } from "../components/loading-skeletons";
import { ErrorState, ResourceErrorState } from "../components/page-states";
import { AddressStep } from "../components/integration-wizard/address-step";
import { ReviewStep } from "../components/integration-wizard/review-step";
import { ConnectStep } from "../components/integration-wizard/connect-step";
import { PublishStep } from "../components/integration-wizard/publish-step";
import { ReadyStep } from "../components/integration-wizard/ready-step";
import { ToolsStep } from "../components/integration-wizard/tools-step";
import { InactiveStep } from "../components/integration-wizard/inactive-step";
import {
  WizardProgress,
  WizardSection,
  type WizardStepId,
} from "../components/integration-wizard/wizard-section";
import { defaultIntegrationManifest } from "../components/agent-editor/utils";
import { useAuth } from "../hooks/use-auth";
import { useOrg } from "../hooks/use-org";
import { usePermissions } from "../hooks/use-permissions";
import { useCreatePackage } from "../hooks/use-mutations";
import { usePackageActivation } from "../hooks/use-library";
import { usePackageDetail } from "../hooks/use-packages";
import {
  useDecideTools,
  useIntegrationDetail,
  useToolPolicyView,
  useToolSnapshotRefresh,
} from "../hooks/use-integrations";
import { useSheetOpens } from "../hooks/use-sheet-opens";
import { useToolBatchReview } from "../hooks/use-tool-batch-review";
import { encodeIconDataUri } from "../lib/icon-image";
import { packageRest } from "../lib/addresses";
import { decidesTools, hasOAuthAuth } from "../lib/integration-tool-policy";
import { manifestServerRead, toolSnapshot } from "../lib/integration-tool-snapshot";
import { toolBatch } from "../lib/tool-batch-decision";
import { getAuths } from "../components/integration-editor/utils";
import {
  integrationWizardStep,
  isRemoteSource,
  reviewedManifest,
  wizardPublishVersion,
  type IntegrationWizardStep,
  wizardCreateBody,
  wizardResumePath,
  wizardReview,
  wizardToolsOutcome,
  wizardToolsPhase,
  type WizardReview,
} from "../lib/integration-wizard";
import { useCurrentSpaceId, useSheetPath, useStudioPath } from "../hooks/use-scope";

const PROGRESS: Record<IntegrationWizardStep, WizardStepId | null> = {
  notRemote: null,
  inactive: null,
  connect: "connect",
  publish: "publish",
  loading: null,
  tools: "tools",
  ready: null,
};

export function IntegrationFromMcpUrlPage() {
  const { t } = useTranslation(["agents", "settings"]);
  const studio = useStudioPath();
  const [params] = useSearchParams();
  const packageId = params.get("package");
  return (
    <div className="flex flex-col gap-6">
      <DetailBar
        title={t("integrationWizard.title")}
        trail={[
          { label: t("integrations.title", { ns: "settings" }), href: studio("integrations") },
        ]}
      />
      {packageId ? (
        <ExistingPackageWizard key={packageId} packageId={packageId} />
      ) : (
        <NewIntegrationWizard />
      )}
    </div>
  );
}

/** Before the package exists: the address and the review. Nothing is stored. */
function NewIntegrationWizard() {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  const [url, setUrl] = useState("");
  const [review, setReview] = useState<WizardReview | null>(null);
  // Read from the space the address names (the wizard is one space's), as the package is then
  // created there.
  const analysis = $api.useMutation("post", "/api/integrations/discover", {
    meta: { errorHandledByCaller: true },
  });
  const create = useCreatePackage("integration", useCurrentSpaceId());
  // « Continuer en configuration manuelle » creates the package as the creation dialog does, then opens it.
  const [manual, setManual] = useState(false);

  // While a creation is in flight nothing it was built from may change: its controls are disabled.
  const changeUrl = (next: string) => {
    if (create.isPending) return;
    setUrl(next);
    setReview(null);
    analysis.reset();
    create.reset();
  };

  // Per call: `analysis.reset()` on an edit detaches the request, so a stale answer never lands.
  const analyse = () => {
    analysis.mutate(
      { body: { url: url.trim() } },
      {
        onSuccess: (result) => {
          setReview(wizardReview(result));
          // A raster the manifest does not take as is is re-encoded; it lands only on this result.
          if (!result.manifest.icon && result.icon_source) {
            void encodeIconDataUri(result.icon_source)
              .then((icon) =>
                setReview((current) =>
                  current?.result === result && !current.icon ? { ...current, icon } : current,
                ),
              )
              .catch(() => {});
          }
        },
      },
    );
  };

  const accepted = (current: WizardReview) =>
    reviewedManifest(defaultIntegrationManifest(currentOrg?.slug, user?.email), current);

  // Rendered, not a mutate callback: a re-render during the request cannot lose the package.
  if (create.data) {
    const created = create.data.id;
    const to = manual
      ? studio(packageRest("integration", created))
      : wizardResumePath(studio("integrations/new/mcp"), created);
    return <Navigate to={to} replace />;
  }

  return (
    <>
      <WizardProgress current={review ? "review" : "address"} />
      <AddressStep
        url={url}
        onUrlChange={changeUrl}
        onSubmit={analyse}
        pending={analysis.isPending}
        disabled={create.isPending}
        error={analysis.error}
      />
      {review && (
        <ReviewStep
          result={review.result}
          edits={review.edits}
          onEditsChange={(edits) => {
            if (create.isPending) return;
            setReview({ ...review, edits });
            create.reset();
          }}
          signInWhenNeeded={review.signInWhenNeeded}
          onSignInWhenNeededChange={(signInWhenNeeded) => {
            if (create.isPending) return;
            setReview({ ...review, signInWhenNeeded });
            create.reset();
          }}
          requiredScopes={review.requiredScopes}
          onRequiredScopesChange={(requiredScopes) => {
            if (create.isPending) return;
            setReview({ ...review, requiredScopes });
            create.reset();
          }}
          icon={review.icon}
          creating={create.isPending ? (manual ? "manual" : "guided") : null}
          createError={create.error}
          onCreate={() => {
            if (create.isPending) return;
            setManual(false);
            create.mutate(wizardCreateBody(accepted(review), "guided"));
          }}
          onManual={() => {
            if (create.isPending) return;
            setManual(true);
            create.mutate(wizardCreateBody(accepted(review), "manual"));
          }}
        />
      )}
      <div>
        <Button variant="outline" render={<Link to={studio("integrations")} />}>
          {t("btn.cancel", { ns: "common" })}
        </Button>
      </div>
    </>
  );
}

/** Once the package exists: the step it is at, read from it. */
function ExistingPackageWizard({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const draft = usePackageDetail("integration", packageId);
  const integration = useIntegrationDetail(packageId);
  const { can } = usePermissions();
  const published = (draft.data?.version_count ?? 0) > 0;
  const decides = decidesTools(can, draft.data);
  const policy = useToolPolicyView(published && decides ? packageId : undefined, decides);
  // Begun by the publish step and shown by the next one: held here, both outlive their step.
  const read = useToolSnapshotRefresh(packageId);
  const decision = useDecideTools(packageId);
  const review = useToolBatchReview(
    policy.data && !read.isPending ? toolBatch(policy.data) : null,
    decision,
  );
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  const [withoutAccount, setWithoutAccount] = useState(false);
  const [decideLater, setDecideLater] = useState(false);
  const activation = usePackageActivation(packageId, {
    enabled: integration.data?.active === false,
  });

  if (draft.isLoading || integration.isLoading) return <TextSkeleton lines={6} />;
  const error = integration.error ?? draft.error;
  if (error) return <ResourceErrorState error={error} />;
  if (!draft.data || !integration.data) return <ErrorState />;

  const detail = integration.data;
  const manifest = detail.manifest as Record<string, unknown>;
  const availability = manifestServerRead(
    detail.manifest,
    detail,
    can("credential-proxy:call-own"),
  );
  const snapshot = toolSnapshot(detail, availability, published);
  const listed = snapshot ? snapshot.summary !== null : null;
  const readState = read.isPending ? "pending" : read.error ? "failed" : "idle";
  const phase = wizardToolsPhase({
    decides,
    governed: snapshot !== undefined && !detail.allow_undeclared_tools,
    settling: detail.proxy_connection.status === "not_published" && integration.isFetching,
    read: readState,
    listed: listed === true,
    policy: policy.data
      ? { rule: policy.data.tool_admission, waiting: review.tools.length }
      : policy.error
        ? "failed"
        : "loading",
    refused: (decision.data?.refused.length ?? 0) > 0,
    later: decideLater,
  });
  const step = integrationWizardStep({
    remote: isRemoteSource(manifest),
    active: detail.active,
    published,
    connection: detail.proxy_connection.status,
    withoutAccount,
    connected:
      detail.auths.length === 0 || detail.auths.some((auth) => auth.connections.length > 0),
    tools: phase,
  });
  if (step === "loading") return <TextSkeleton lines={6} />;
  const version = wizardPublishVersion(draft.data.manifest?.version);
  const detailPath = studio(packageRest("integration", packageId));
  const name = detail.display_name;

  return (
    <>
      <WizardProgress current={PROGRESS[step]} />
      {step !== "ready" && step !== "notRemote" && (
        <p className="text-muted-foreground text-sm">
          {published
            ? t("integrationWizard.resume.published", { name, version: detail.manifest.version })
            : t("integrationWizard.resume.draft", { name })}
        </p>
      )}
      {step === "notRemote" && (
        <WizardSection
          title={t("integrationWizard.notRemote.title")}
          description={t("integrationWizard.notRemote.description", { name })}
        >
          <div>
            <Button render={<Link to={detailPath} />}>{t("integrationWizard.open")}</Button>
          </div>
        </WizardSection>
      )}
      {step === "inactive" && <InactiveStep flow={activation} name={name} />}
      {step === "connect" && (
        <ConnectStep
          packageId={packageId}
          detail={detail}
          onContinueWithoutAccount={() => setWithoutAccount(true)}
        />
      )}
      {step === "publish" &&
        (version ? (
          <PublishStep
            packageId={packageId}
            draft={draft.data}
            version={version}
            onPublished={() => {
              if (availability === "available") read.run();
            }}
          />
        ) : (
          <ErrorState />
        ))}
      {step === "tools" && phase !== "loading" && phase !== "settled" && (
        <ToolsStep
          phase={phase}
          review={review}
          policyError={policy.error}
          futureApproved={policy.data?.tool_admission === "auto"}
          scoped={hasOAuthAuth(getAuths(manifest))}
          snapshot={snapshot}
          read={read}
          decision={decision}
          onLater={() => setDecideLater(true)}
        />
      )}
      {step === "ready" && (
        <ReadyStep
          packageId={packageId}
          detail={detail}
          tools={wizardToolsOutcome({
            policy: policy.data,
            open: detail.allow_undeclared_tools,
            listed,
            read: readState,
          })}
          detailPath={detailPath}
          toolsPath={opens(packageId) ? sheet(packageId, { tab: "tools" }) : null}
        />
      )}
      {/* The tools step has its own « Décider plus tard »; the ready step its own ways on. */}
      {step !== "tools" && step !== "ready" && step !== "notRemote" && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" render={<Link to={studio("integrations")} />}>
            {t("integrationWizard.resume.later")}
          </Button>
          <Button variant="ghost" render={<Link to={detailPath} />}>
            {t("integrationWizard.open")}
          </Button>
        </div>
      )}
    </>
  );
}
