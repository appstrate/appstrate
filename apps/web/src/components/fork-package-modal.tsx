// SPDX-License-Identifier: Apache-2.0

import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { SLUG_REGEX } from "@appstrate/core/naming";
import { FormModal } from "./form-modal";
import { FormItem } from "@/components/app-ui/form-item";
import { Input } from "@appstrate/ui/components/input";
import { useForkPackage } from "../hooks/use-packages";
import { useSpaceLink } from "../hooks/use-current-space";
import { useOrg } from "../hooks/use-org";
import { errorMessage } from "../lib/mutation-error";
import { usePackageAddress } from "../hooks/use-scope";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { preselectedStepSpace } from "../lib/space-step";
import { SpaceField, type StepChoiceSpace } from "./space-step-dialog";

interface Props {
  onClose: () => void;
  packageId: string;
  /** The spaces the copy may be created in: one is named by the caller, several asked here. */
  spaces: readonly StepChoiceSpace[];
  defaultName: string;
  type: string;
}

/** Mounted by the caller while open: closing abandons the name. */
export function ForkPackageModal({ onClose, packageId, spaces, defaultName, type }: Props) {
  const { t } = useTranslation(["agents", "common"]);
  const { currentOrg } = useOrg();
  const navigate = useNavigate();
  const linkInSpace = useSpaceLink();
  const packagePage = usePackageAddress();
  const forkMutation = useForkPackage();
  const asksSpace = useSpansSpaces() && spaces.length > 1;
  // Across spaces with a choice, the personal space first; a single space is the copy's.
  const [chosen, setChosen] = useState(() => preselectedStepSpace(spaces));
  const spaceId = asksSpace ? chosen : (spaces[0]?.id ?? null);

  const [name, setName] = useState(defaultName.toLowerCase());
  const [error, setError] = useState<string | null>(null);
  const isValid = SLUG_REGEX.test(name);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!spaceId) return;
    setError(null);
    forkMutation.mutate(
      { packageId, name, spaceId },
      {
        onSuccess: (result) => {
          onClose();
          navigate(linkInSpace(packagePage(type, result.id), spaceId));
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  const orgSlug = currentOrg?.slug ?? "";

  return (
    <FormModal
      inSpace={asksSpace ? false : (spaceId ?? false)}
      onClose={onClose}
      title={t("fork.title")}
      onSubmit={onSubmit}
      isPending={forkMutation.isPending}
      submitLabel={t("fork.button")}
      submitDisabled={!isValid || !spaceId}
      error={error}
    >
      {asksSpace && <SpaceField spaces={spaces} value={chosen} onChange={setChosen} />}
      <FormItem
        id="fork-name"
        label={t("fork.nameLabel")}
        error={name && !isValid ? t("fork.invalidName") : undefined}
      >
        <Input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase())}
          placeholder={t("fork.namePlaceholder")}
          required
          autoFocus
        />
      </FormItem>
      <p className="text-muted-foreground text-sm">
        {t("fork.prefix")}{" "}
        <code className="text-foreground">
          @{orgSlug}/{name || "..."}
        </code>
      </p>
    </FormModal>
  );
}
