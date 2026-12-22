// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { errorMessage } from "../lib/mutation-error";

/** Runs a table could not read, said in the line that stands for them, with a way to ask again. */
export function RunsReadError({
  message,
  error,
  retry,
}: {
  message: string;
  error: unknown;
  retry: () => void;
}) {
  const { t } = useTranslation("common");
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 text-sm">
      <span>
        {message} {errorMessage(error)}
      </span>
      <Button variant="link" size="sm" className="desktop-pointer:h-8 h-11 px-0" onClick={retry}>
        {t("btn.retry")}
      </Button>
    </div>
  );
}
