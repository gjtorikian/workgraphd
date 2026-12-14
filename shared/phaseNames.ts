/**
 * Names pi-workgraph stored a phase under before, by the name that replaced
 * it. The review phase was first stored as `judging`.
 *
 * pi-workgraph reads a former name as the current one (its src/lifecycle.ts
 * `currentPhaseName`) and writes the current name at the next transition, so
 * a store is never rewritten in bulk. This board reads the same stores and
 * the same audit trail, so it has to read them the same way: an issue or an
 * audit entry written before the rename still means what it meant.
 */
const FORMER_PHASE_NAMES: ReadonlyMap<string, string> = new Map([
  ["judging", "reviewing"],
]);

/** A stored phase name as it is called now. Any other text comes back as
 * it was. */
export function currentPhaseName(name: string): string {
  return FORMER_PHASE_NAMES.get(name) ?? name;
}
