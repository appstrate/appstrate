// SPDX-License-Identifier: Apache-2.0

/**
 * assistant-ui carries a message's own metadata under `metadata.custom`, which the AI SDK adapter
 * forwards as is. Appstrate's typed message metadata (`metadata.appstrate`, persisted and read by
 * the server) sits at the top of the AI SDK message, so a send lifts the one into the other.
 */
export function withAppstrateMetadata<M>(message: M): M {
  const metadata = (message as { metadata?: { custom?: { appstrate?: unknown } } } | undefined)
    ?.metadata;
  const appstrate = metadata?.custom?.appstrate;
  if (appstrate === undefined) return message;
  return { ...(message as object), metadata: { appstrate } } as M;
}
