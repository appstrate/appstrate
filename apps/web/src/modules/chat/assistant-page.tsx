// SPDX-License-Identifier: Apache-2.0

/**
 * My assistant: what the reader's own assistant is told, loads, remembers and may use while they
 * are away. The page is the same from every space, and lives in the chat.
 */

import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, EyeOff, MessageSquarePlus, Trash2, Wrench } from "lucide-react";
import { reconcileModelGenerationSettings } from "@appstrate/core/model-generation";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { Textarea } from "@appstrate/ui/components/textarea";
import { ResourcePicker, type CatalogItem } from "../../components/agent-editor/resource-section";
import { ConfirmModal } from "../../components/confirm-modal";
import { DataTable, type DataColumn } from "../../components/data-table";
import { AssistantBodySkeleton } from "../../components/loading-skeletons";
import { ModelGenerationFields } from "../../components/model-generation-fields";
import { ModelSelect } from "../../components/model-select";
import { PageActionsMenu } from "../../components/page-actions-menu";
import { PageHeader } from "../../components/page-header";
import { EmptyState } from "../../components/page-states";
import { RetryAlert } from "../../components/retry-alert";
import { RoleLimitNotice } from "../../components/role-limit-notice";
import { rowActionsColumn } from "../../components/row-actions-column";
import { ManualSave } from "../../components/settings/manual-save";
import { SaveFeedback } from "../../components/settings/save-feedback";
import { SettingRow, SettingsGroup } from "../../components/settings/setting-row";
import { SpaceNameOf } from "../../components/space-name";
import { CellText } from "../../components/table-cells";
import { TableRowActions } from "../../components/table-row-actions";
import {
  useAssistant,
  useAssistantAccess,
  useDeleteAssistant,
  useOpenAssistant,
  useUpdateAssistant,
  type Assistant,
} from "../../hooks/use-assistant";
import { useModels } from "../../hooks/use-models";
import { usePackageList } from "../../hooks/use-packages";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useChatPath } from "../../hooks/use-scope";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { errorMessage } from "../../lib/mutation-error";
import { isModelPinUnavailable } from "../../lib/model-selectability";
import { PAGE_COLUMN } from "../../lib/page-column";
import { inheritOptionLabel } from "../../lib/setting-level";
import { AssistantAway } from "./assistant-away";
import { AssistantMemories } from "./assistant-memories";

/** The server's own (`updateAssistantBody`). */
const MAX_INSTRUCTIONS = 20_000;
const MAX_SKILLS = 50;

export function AssistantPage() {
  const access = useAssistantAccess();
  const { data, error, refetch } = useAssistant();
  const { mutate: create, error: refused } = useOpenAssistant();
  const deletion = useDeleteAssistant();
  // Deleted from here, it is not made again while the page leaves.
  const missing =
    access === "granted" && data === null && !deletion.isPending && !deletion.isSuccess;
  useEffect(() => {
    if (missing) create();
  }, [missing, create]);
  const assistant = data ?? undefined;
  return (
    // The chat's shell never scrolls: the page does.
    <div className="min-h-0 min-w-0 overflow-y-auto">
      <div className={PAGE_COLUMN}>
        <AssistantHeader
          assistant={access === "granted" ? assistant : undefined}
          deletion={deletion}
        />
        <AssistantBody
          access={access}
          assistant={assistant}
          error={missing ? refused : error}
          onRetry={() => (missing ? create() : void refetch())}
        />
      </div>
    </div>
  );
}

function AssistantBody({
  access,
  assistant,
  error,
  onRetry,
}: {
  access: ReturnType<typeof useAssistantAccess>;
  assistant: Assistant | undefined;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation("chat");
  if (access === "preview") return <EmptyState icon={EyeOff} message={t("assistant.previewed")} />;
  if (access === "refused") {
    return (
      <RoleLimitNotice refusal={{ refusal: "chat:assistant.roleLimit", needs: ["chat:write"] }} />
    );
  }
  if (assistant) return <AssistantSettings key={assistant.id} assistant={assistant} />;
  return error ? (
    <RetryAlert message={errorMessage(error)} onRetry={onRetry} />
  ) : (
    <AssistantBodySkeleton />
  );
}

function AssistantHeader({
  assistant,
  deletion,
}: {
  assistant: Assistant | undefined;
  deletion: ReturnType<typeof useDeleteAssistant>;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const chat = useChatPath();
  const packagePage = usePackagePagePath();
  const grants = useRowSpaceGrants();
  const [deleting, setDeleting] = useState(false);
  const agentPage = assistant && packagePage("agent", assistant.id, assistant.spaceId);
  return (
    <>
      <PageHeader
        variant="collection"
        title={t("assistant.title")}
        breadcrumbs={[
          { label: t("common:products.chat"), href: chat() },
          { label: t("assistant.title") },
        ]}
        actions={
          assistant && (
            <PageActionsMenu
              primary={{
                id: "discuss",
                label: t("assistant.discuss"),
                icon: MessageSquarePlus,
                to: chat(),
              }}
              actions={[
                {
                  id: "agent-page",
                  label: t("assistant.agentPage"),
                  icon: Bot,
                  to: agentPage ?? undefined,
                  hidden: !agentPage,
                },
                {
                  id: "delete",
                  label: t("common:btn.delete"),
                  icon: Trash2,
                  destructive: true,
                  hidden: !grants(assistant.spaceId, "agents:delete"),
                  onSelect: () => setDeleting(true),
                },
              ]}
            />
          )
        }
      />
      <ConfirmModal
        open={deleting}
        onClose={() => setDeleting(false)}
        title={t("assistant.deleteTitle")}
        description={t("assistant.deleteConfirm")}
        confirmLabel={t("common:btn.delete")}
        isPending={deletion.isPending}
        onConfirm={() => assistant && deletion.mutate(assistant)}
      />
    </>
  );
}

function AssistantSettings({ assistant }: { assistant: Assistant }) {
  return (
    <>
      <AssistantDefinition assistant={assistant} />
      <AssistantSkills assistant={assistant} />
      <MemorySection assistant={assistant} />
      <AssistantAway assistant={assistant} />
    </>
  );
}

/** Saved together, on demand. */
function AssistantDefinition({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation(["chat", "settings", "agents"]);
  const update = useUpdateAssistant();
  const { data: models = [] } = useModels();
  const draft = useSettingDraft({
    instructions: assistant.instructions,
    model_id: assistant.model_id,
    generation: assistant.generation,
  });
  const { instructions, model_id, generation } = draft.value;
  const byDefault = models.find((model) => model.is_default);
  const modelOf = (id: string | null) =>
    id === null ? byDefault : models.find((model) => model.id === id);
  const written = instructions.trim().length > 0;
  return (
    <div className="mb-8">
      <SettingsGroup className="mb-2">
        <SettingRow
          label={t("assistant.instructions")}
          note={written ? undefined : t("assistant.instructionsRequired")}
        >
          {(labelId) => (
            <Textarea
              aria-labelledby={labelId}
              aria-invalid={!written}
              value={instructions}
              maxLength={MAX_INSTRUCTIONS}
              rows={8}
              className="max-h-[60dvh]"
              onChange={(event) =>
                draft.set((previous) => ({ ...previous, instructions: event.target.value }))
              }
            />
          )}
        </SettingRow>
        <SettingRow
          label={t("assistant.model")}
          description={
            isModelPinUnavailable(models, model_id) && (
              <span className="text-warning">{t("assistant.modelUnavailable")}</span>
            )
          }
        >
          <ModelSelect
            models={models}
            value={model_id}
            inherit={{
              label: inheritOptionLabel(t, "organization", byDefault?.label ?? null),
              modelId: byDefault?.id ?? null,
            }}
            onChange={(id) =>
              draft.set((previous) => ({
                ...previous,
                model_id: id,
                generation:
                  previous.generation &&
                  reconcileModelGenerationSettings(previous.generation, modelOf(id)?.generation),
              }))
            }
          />
        </SettingRow>
        <ModelGenerationFields
          model={modelOf(model_id)}
          value={generation ?? {}}
          onChange={(next) => draft.set((previous) => ({ ...previous, generation: next }))}
        />
      </SettingsGroup>
      <ManualSave
        dirty={draft.dirty}
        saveDisabled={!written}
        onDiscard={draft.reset}
        onSave={async () => {
          const sent = draft.value;
          const { instructions, model_id, generation } = await update.mutateAsync(sent);
          draft.accept(sent, { instructions, model_id, generation });
        }}
      />
    </div>
  );
}

type Skill = Assistant["skills"][number];

/** Applied one by one, as soon as picked. */
function AssistantSkills({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation(["chat", "common"]);
  const update = useUpdateAssistant();
  const [picking, setPicking] = useState(false);
  const { skills } = assistant;
  const ids = skills.map(({ id }) => id);
  const columns: DataColumn<Skill>[] = [
    {
      id: "name",
      header: t("assistant.skillName"),
      width: 160,
      elastic: true,
      cell: ({ display_name }) => (
        <CellText strong title={display_name}>
          {display_name}
        </CellText>
      ),
    },
    {
      id: "space",
      header: t("assistant.skillSpace"),
      width: 180,
      narrowWidth: 120,
      cell: ({ home_space_id }) => (
        <SpaceNameOf
          spaceId={home_space_id}
          fallback={<CellText>{t("assistant.skillSpaceUnknown")}</CellText>}
          className="text-muted-foreground"
        />
      ),
    },
    rowActionsColumn<Skill>(({ id, display_name }) => (
      <TableRowActions
        menuLabel={t("assistant.rowActions", { name: display_name })}
        actions={[
          {
            id: "remove",
            label: t("common:btn.remove"),
            icon: Trash2,
            destructive: true,
            disabled: update.isPending,
            onSelect: () => update.mutate({ skills: ids.filter((other) => other !== id) }),
          },
        ]}
      />
    )),
  ];
  return (
    <Section
      title={t("assistant.skills")}
      status={
        <SaveFeedback
          pending={update.isPending}
          success={update.isSuccess}
          error={update.isError}
        />
      }
      action={
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-sm:h-10"
          disabled={update.isPending || skills.length >= MAX_SKILLS}
          onClick={() => setPicking(true)}
        >
          {t("common:btn.add")}
        </Button>
      }
    >
      <DataTable
        tableId="assistant-skills"
        label={t("assistant.skills")}
        columns={columns}
        rows={skills}
        rowKey={({ id }) => id}
        empty={<EmptyState icon={Wrench} message={t("assistant.skillsEmpty")} compact />}
      />
      {picking && (
        <SkillPicker
          taken={ids}
          onClose={() => setPicking(false)}
          onAdd={(added) => {
            setPicking(false);
            update.mutate({ skills: [...ids, ...added].slice(0, MAX_SKILLS) });
          }}
        />
      )}
    </Section>
  );
}

const NO_ITEMS: CatalogItem[] = [];

/** Reads the skills of every space the reader reaches, once opened. */
function SkillPicker({
  taken,
  onClose,
  onAdd,
}: {
  taken: readonly string[];
  onClose: () => void;
  onAdd: (ids: string[]) => void;
}) {
  const { t } = useTranslation("chat");
  const { data = NO_ITEMS, isLoading } = usePackageList("skill", true);
  return (
    <ResourcePicker
      title={t("assistant.skillsAdd")}
      items={data.filter(({ id }) => !taken.includes(id))}
      isLoading={isLoading}
      onClose={onClose}
      onAdd={onAdd}
    />
  );
}

function MemorySection({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const update = useUpdateAssistant();
  const enabled = assistant.memory_enabled;
  return (
    <Section title={t("assistant.memory")}>
      <SettingRow
        variant="toggle"
        label={t("assistant.memorySwitch")}
        description={enabled ? undefined : t("assistant.memoryOff")}
        className="pb-4"
        status={
          <SaveFeedback
            pending={update.isPending}
            success={update.isSuccess}
            error={update.isError}
          />
        }
      >
        {(labelId) => (
          <Switch
            aria-labelledby={labelId}
            checked={enabled}
            disabled={update.isPending}
            onCheckedChange={(memory_enabled) => update.mutate({ memory_enabled })}
          />
        )}
      </SettingRow>
      <AssistantMemories assistantId={assistant.id} spaceId={assistant.spaceId} enabled={enabled} />
    </Section>
  );
}

function Section({
  title,
  status,
  action,
  children,
}: {
  title: string;
  status?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="mb-10">
      <div className="mb-3 flex min-h-8 items-center gap-3">
        <h2 className="text-base font-semibold">{title}</h2>
        {status}
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </section>
  );
}
