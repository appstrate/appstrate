// SPDX-License-Identifier: Apache-2.0

/**
 * The two defaults every screen inherits from the shared client: a refused
 * query is not asked again, and a refused mutation is never silent.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from "bun:test";
import { toast } from "sonner";
import { ApiError } from "../../api/errors.ts";
import { queryClient, shouldRetryQuery } from "../query-client.ts";
import { fileBlobKeys } from "../query-keys.ts";
import i18n, { i18nReady } from "../../i18n.ts";

// The i18n instance is shared by every file of the process, and the forbidden
// case asserts French copy: pin the language rather than inherit a neighbour's.
await i18nReady;
await i18n.changeLanguage("fr");

describe("shouldRetryQuery", () => {
  it("does not re-ask a refusal", () => {
    expect(shouldRetryQuery(0, new ApiError("not_found", "Not found", 404))).toBe(false);
  });

  it("retries a transient failure once", () => {
    const unavailable = new ApiError("unavailable", "Unavailable", 503);
    expect(shouldRetryQuery(0, unavailable)).toBe(true);
    expect(shouldRetryQuery(1, unavailable)).toBe(false);
  });
});

describe("failed mutations", () => {
  let toastError: Mock<typeof toast.error>;

  beforeEach(() => {
    toastError = spyOn(toast, "error").mockImplementation(() => "");
  });
  afterEach(() => {
    toastError.mockRestore();
    queryClient.getMutationCache().clear();
  });

  const fail = (
    options: { onError?: () => void; meta?: { errorHandledByCaller: true } } = {},
    error = new ApiError("blocked_url", "URL is blocked", 400),
  ) =>
    queryClient
      .getMutationCache()
      .build(queryClient, {
        ...options,
        mutationFn: () => Promise.reject(error),
      })
      .execute(undefined)
      .catch(() => undefined);

  it("toasts the refusal of a mutation that handles nothing itself", async () => {
    await fail();

    expect(toastError).toHaveBeenCalledTimes(1);
    // The refusal's translated sentence, not the server's English detail.
    expect(toastError.mock.calls[0]![0]).toBe(
      i18n.t("common:apiError.blocked_url", { message: "URL is blocked" }),
    );
  });

  // An `onError` rolls a cache back or invalidates far more often than it
  // reports: inferring "handled" from it left a refused deactivation silent.
  it("still toasts when the hook has an onError of its own", async () => {
    await fail({ onError: () => {} });

    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the hook hands the failure to its callers", async () => {
    await fail({ meta: { errorHandledByCaller: true } });

    expect(toastError).not.toHaveBeenCalled();
  });

  // An admin demoted while the invite dialog is open: the 403 re-reads the
  // permissions, the gate unmounts the dialog, and its inline error with it.
  it("toasts a forbidden even when the hook opted out", async () => {
    await fail(
      { meta: { errorHandledByCaller: true } },
      new ApiError("forbidden", "Insufficient permissions: members:invite required", 403),
    );

    expect(toastError).toHaveBeenCalledTimes(1);
    // One sentence of ours: the server's English detail never reaches the toast.
    expect(toastError.mock.calls[0]![0]).toBe(
      "Vous n'avez pas les droits nécessaires pour cette action. Vos droits sont détaillés dans Paramètres › Espace de travail › Mon accès.",
    );
  });

  it("keeps the opt-out for a 403 with another code", async () => {
    await fail(
      { meta: { errorHandledByCaller: true } },
      new ApiError("storage_limit_exceeded", "Storage quota exceeded", 403),
    );

    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("file blob cache", () => {
  it("revokes the object URL when the entry leaves the cache", () => {
    const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      queryClient.setQueryData(fileBlobKeys.detail("file_1", {}), "blob:one");
      queryClient.setQueryData(["other", "file_1"], "blob:untouched");
      queryClient.removeQueries({ queryKey: [fileBlobKeys.root] });
      queryClient.removeQueries({ queryKey: ["other"] });
      expect(revoke.mock.calls).toEqual([["blob:one"]]);
    } finally {
      revoke.mockRestore();
    }
  });
});
