// SPDX-License-Identifier: Apache-2.0

/**
 * Resolve the recursive {@link TypeShape} of an exported type from
 * `@appstrate/shared-types`, using the TypeScript 7 compiler API.
 *
 * Used by verify-openapi step #7 to compare a shared-type's required fields —
 * at every nesting level — against the OpenAPI response schema that mirrors it.
 *
 * `getPropertiesOfType` flattens `extends` / intersection types, so a type like
 * `EnrichedRun = RunWireDto & {…}` reports the full merged property set. A
 * property is treated as OPTIONAL when it carries the `Optional` symbol flag
 * (`x?: T`) or its type admits `undefined` (`x: T | undefined`) — the two
 * spellings say the same thing to a consumer, and reading only the first made
 * the reverse comparison depend on which one the author chose. Everything else
 * is required, `| null` included: that guarantees the key. Both sets are
 * reported because step 7 compares the two declarations in both directions.
 */
import { join } from "node:path";
import {
  API,
  IndexKind,
  SymbolFlags,
  TypeFlags,
  type Checker,
  type Type,
  type TypeReference,
  type UnionType,
} from "typescript/async";

const SHARED_TYPES = join(import.meta.dir, "..", "..", "packages/shared-types");
const ENTRY = join(SHARED_TYPES, "src/index.ts");

/**
 * Recursive shape of a shared-type, used by verify-openapi step #7 to compare
 * required fields at every nesting level. `nested` maps a property name to the
 * shape of its value type when that type is a closed object — or, for an array
 * property, the shape of its element type. Properties whose type is a primitive,
 * a union, a `Record` (index signature), `Date`, or an otherwise-open type are
 * absent from `nested` (not comparable structurally).
 */
export interface TypeShape {
  required: Set<string>;
  /**
   * Properties the type says may be absent — declared `x?: T`, or typed
   * `x: T | undefined`. Kept alongside `required` because step 7
   * compares in both directions, and the two are not complements: a name
   * absent from BOTH sets is a name the type does not declare at all, which
   * neither direction may report.
   */
  optional: Set<string>;
  nested: Map<string, TypeShape>;
}

/**
 * Does this type admit `undefined` as a value?
 *
 * `x?: T` and `x: T | undefined` are the same fact to a consumer — both hand it
 * a value it has to guard — so both count as optional. Reading only the
 * `Optional` symbol flag made the drift step 7 exists to catch depend on which
 * spelling the author chose: `generation?: X | null` was reported,
 * `generation: X | null | undefined` was not, and it is the second spelling that
 * a `?? fallback` for an impossible case hides behind most comfortably.
 */
async function admitsUndefined(type: Type): Promise<boolean> {
  return (await constituents(type)).some((t) => (t.flags & TypeFlags.Undefined) !== 0);
}

/** The members of a union, or the type itself. */
async function constituents(type: Type): Promise<readonly Type[]> {
  return type.flags & TypeFlags.Union ? (type as UnionType).getTypes() : [type];
}

/** Strip `null` / `undefined` from a union; return the single remaining type, or null if 0 or >1 remain. */
async function stripNullish(type: Type): Promise<Type | null> {
  if (!(type.flags & TypeFlags.Union)) return type;
  const rest = (await constituents(type)).filter(
    (t) => !(t.flags & (TypeFlags.Null | TypeFlags.Undefined)),
  );
  return rest.length === 1 ? rest[0]! : null;
}

/** A type we can descend into for structural required-field comparison (a closed object, not a Record/Date/array). */
async function closedObjectType(checker: Checker, type: Type): Promise<Type | null> {
  const core = await stripNullish(type);
  if (!core) return null;
  // Object OR intersection-of-objects (e.g. `SchemaWrapper & { current }`).
  // getPropertiesOfType flattens intersections, so both are descendable.
  if (!(core.flags & (TypeFlags.Object | TypeFlags.Intersection))) return null;
  const name = (await core.getSymbol())?.name;
  if (name === "Date" || name === "Array" || name === "ReadonlyArray") return null;
  // A string index signature means it's a map (Record<string, X>) — not a fixed shape.
  if (await checker.getIndexInfoOfType(core, IndexKind.String)) return null;
  if ((await core.getProperties()).length === 0) return null;
  return core;
}

/** If `type` is an array/readonly-array, return its element type; else null. */
async function arrayElementType(checker: Checker, type: Type): Promise<Type | null> {
  const core = await stripNullish(type);
  if (!core) return null;
  const name = (await core.getSymbol())?.name;
  if (name !== "Array" && name !== "ReadonlyArray") return null;
  const args = await checker.getTypeArguments(core as TypeReference);
  return args.length === 1 ? args[0]! : null;
}

async function buildShape(
  checker: Checker,
  type: Type,
  depth: number,
  ancestors: ReadonlySet<number>,
): Promise<TypeShape> {
  const shape: TypeShape = { required: new Set(), optional: new Set(), nested: new Map() };
  if (depth > 8 || ancestors.has(type.id)) return shape;
  const path = new Set(ancestors).add(type.id);

  const props = await checker.getPropertiesOfType(type);
  const types = await checker.getTypeOfSymbol(props);
  await Promise.all(
    props.map(async (prop, i) => {
      const propType = types[i]!;
      const optional =
        (prop.flags & SymbolFlags.Optional) !== 0 || (await admitsUndefined(propType));
      (optional ? shape.optional : shape.required).add(prop.name);

      // Array-of-object → descend into element shape; closed object → descend.
      const elem = await arrayElementType(checker, propType);
      const target = await closedObjectType(checker, elem ?? propType);
      if (target) shape.nested.set(prop.name, await buildShape(checker, target, depth + 1, path));
    }),
  );
  return shape;
}

export interface SharedTypes extends AsyncDisposable {
  /**
   * The recursive {@link TypeShape} of an exported shared-type. Throws if the
   * type is not an exported member of `@appstrate/shared-types`.
   */
  getTypeShape(typeName: string): Promise<TypeShape>;
}

/** Load `@appstrate/shared-types`. The compiler is a child process: dispose it, or the caller never exits. */
export async function openSharedTypes(): Promise<SharedTypes> {
  const api = new API();
  const config = join(SHARED_TYPES, "tsconfig.json");
  const snapshot = await api.createSnapshot({ openProjects: [config] });
  const checker = snapshot.getConfiguredProject(config)?.checker;
  const module = await checker?.getSymbolOfSourceFile(ENTRY);
  if (!checker || !module) {
    await api.close();
    throw new Error(`ts-interface-required-keys: could not load ${ENTRY}`);
  }
  const exported = new Map((await checker.getExportsOfModule(module)).map((s) => [s.name, s]));

  return {
    async getTypeShape(typeName) {
      const symbol = exported.get(typeName);
      if (!symbol) {
        throw new Error(
          `ts-interface-required-keys: "${typeName}" is not exported from @appstrate/shared-types`,
        );
      }
      const target =
        symbol.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(symbol) : symbol;
      return buildShape(checker, await checker.getDeclaredTypeOfSymbol(target), 0, new Set());
    },
    [Symbol.asyncDispose]: () => api.close(),
  };
}
