// SPDX-License-Identifier: Apache-2.0

/**
 * An agent that asks its questions before it answers, for real: a saved agent holding `ask_user`,
 * and the local model that calls it.
 */

import type { ApiClient } from "./api-client.ts";
import { withLocalChatModel } from "./chat-model.ts";

export const FOLDER = {
  question: "Dans quel dossier ranger les factures ?",
  choices: [{ label: "Clients", help: "Un dossier par client" }, { label: "Comptabilité" }],
};
export const NAME = { question: "Comment nommer le fichier ?" };

/** Runs `run` with a default model that asks `questions`, then says what it was told. */
export const withAskingModel = <T>(
  apiClient: Pick<ApiClient, "post" | "put">,
  questions: readonly object[],
  run: () => Promise<T>,
): Promise<T> =>
  withLocalChatModel(
    apiClient,
    {
      modelId: "local-asking",
      input: ["text"],
      reply: ({ messages }) => {
        const read = JSON.stringify(messages.filter(({ role }) => role !== "system"));
        if (read.includes("Et maintenant ?")) return "Je continue.";
        if (read.includes("Chosen: Clients")) return "Rangé dans Clients.";
        if (read.includes('role":"tool')) return "C'est noté.";
        return { name: "ask_user", arguments: { questions } };
      },
    },
    async ({ presetId }) => {
      const set = await apiClient.put("/models/default", { modelId: presetId });
      if (!set.ok()) throw new Error(`Set default model failed: ${await set.text()}`);
      return run();
    },
  );

/** A published agent taking a `message`, which may ask; `requires`: an integration it cannot do without. */
export async function createAskingAgent(
  client: Pick<ApiClient, "post">,
  scope: string,
  name: string,
  requires?: string,
): Promise<string> {
  const id = `${scope}/${name}`;
  const created = await client.post("/packages/agents", {
    manifest: {
      schema_version: "0.1",
      type: "agent",
      name: id,
      version: "1.0.0",
      display_name: "Rangement",
      _meta: { "dev.appstrate/interaction": { message_field: "message" } },
      input: { schema: { type: "object", properties: { message: { type: "string" } } } },
      dependencies: {
        integrations: { "@appstrate/platform": "^1.0.0", ...(requires && { [requires]: "1.0.0" }) },
      },
      integrations_configuration: {
        "@appstrate/platform": { tools: ["ask_user"] },
        ...(requires && { [requires]: { required: true, tools: ["api_call"] } }),
      },
    },
    content: "File the invoices. Ask where when you do not know.",
  });
  if (!created.ok()) throw new Error(`Create agent failed: ${await created.text()}`);
  return id;
}

/** Launches `agent` with `message` under `options`, and resolves once its run waits for an answer. */
export async function launchUntilAsked(
  client: Pick<ApiClient, "get" | "post">,
  agent: string,
  message: string,
  options: { connection_overrides?: Record<string, string[]> } = {},
): Promise<string> {
  const launched = await client.post(`/agents/${agent}/run`, { input: { message }, ...options });
  if (!launched.ok()) throw new Error(`Launch failed: ${await launched.text()}`);
  const { id } = (await launched.json()) as { id: string };
  const { status, error } = (await (await client.get(`/runs/${id}?wait=true`)).json()) as {
    status: string;
    error: string | null;
  };
  if (status !== "input_required") throw new Error(`The run is ${status}, not asking: ${error}`);
  return id;
}
