// SPDX-License-Identifier: Apache-2.0

import { Fact, FactGrid } from "./fact-grid.tsx";

/**
 * A run's structured output read as facts: one label above one value, in the
 * `FactGrid` shape of the manifest view. The label is the
 * field's `title` in the agent's output schema, and its `description` sits
 * under the value; a field the schema does not describe keeps its key. Schema
 * fields come first, in schema order, then whatever else the run returned.
 *
 * Deliberately shallow: a nested object or array of objects is shown as
 * indented JSON inside its cell. The whole output as JSON is in the run's
 * Trace, on the call that recorded it.
 */

interface FieldDoc {
  title?: string;
  description?: string;
}

/** The documented properties of a JSON schema, read defensively (schemas are agent-authored). */
function schemaFields(schema: unknown): Record<string, FieldDoc> {
  if (!schema || typeof schema !== "object") return {};
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object") return {};
  const out: Record<string, FieldDoc> = {};
  for (const [key, raw] of Object.entries(properties)) {
    if (!raw || typeof raw !== "object") continue;
    const { title, description } = raw as { title?: unknown; description?: unknown };
    out[key] = {
      title: typeof title === "string" && title ? title : undefined,
      description: typeof description === "string" && description ? description : undefined,
    };
  }
  return out;
}

/** Null, or a text, a list or an object that holds nothing. */
function isEmpty(value: unknown): boolean {
  if (typeof value === "string") return value.trim() === "";
  return value == null || (typeof value === "object" && Object.keys(value).length === 0);
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return ["string", "number", "boolean"].includes(typeof value);
}

function FactValue({ value }: { value: unknown }) {
  // Returned empty is an answer too: its field stays, and says so.
  if (isEmpty(value)) return <span className="text-muted-foreground">—</span>;
  if (typeof value === "string") return <span className="whitespace-pre-wrap">{value}</span>;
  if (typeof value === "number") return <span className="tabular-nums">{value}</span>;
  if (Array.isArray(value) && value.every((item) => isPrimitive(item) && !isEmpty(item))) {
    return <span>{value.join(", ")}</span>;
  }
  if (isPrimitive(value)) return <code className="font-mono text-xs">{String(value)}</code>;
  return (
    <pre className="bg-muted overflow-x-auto rounded-md p-2 font-mono text-xs">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function StructuredOutput({
  value,
  schema,
}: {
  value: Record<string, unknown>;
  /** The agent's output JSON schema, when known. */
  schema?: unknown;
}) {
  const fields = schemaFields(schema);
  const keys = [
    ...Object.keys(fields).filter((key) => key in value),
    ...Object.keys(value).filter((key) => !(key in fields)),
  ];
  return (
    <FactGrid columns={1} className="gap-y-4">
      {keys.map((key) => (
        <Fact key={key} label={fields[key]?.title ?? key}>
          <FactValue value={value[key]} />
          {fields[key]?.description && (
            <p className="text-muted-foreground mt-1 text-xs">{fields[key].description}</p>
          )}
        </Fact>
      ))}
    </FactGrid>
  );
}
