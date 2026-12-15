import { searchRequests } from "../github.ts";
import { HttpError } from "../httpError.ts";
import { clean } from "./journal.ts";
import { repository } from "./projects.ts";
import type { View } from "./view.ts";

type Kind = "reviews" | "assigned";
type Item = {
  projectId: string;
  project: string;
  kind: Kind;
  url: string;
  title: string;
};
export async function discover(v: View, kind: Kind | "all") {
  const items: Item[] = [],
    warnings: string[] = [];
  const kinds: Kind[] = kind === "all" ? ["reviews", "assigned"] : [kind];
  const result = { hostId: v.hostId, items, warnings };
  if (!v.repos.size) {
    warnings.push("No registered GitHub origins.");
    return result;
  }
  const results = await Promise.all(
    kinds.map((k) => searchRequests(k).catch(() => null)),
  );
  if (results.every((r) => !r))
    throw new HttpError(
      503,
      "GitHub search failed. Check gh auth status and search limits on the host.",
    );
  const origins = new Map<string, string | null>();
  for (const [p, name] of v.repos) {
    const key = name.toLowerCase();
    origins.set(key, origins.has(key) ? null : p);
  }
  const skipped = new Set<string>();
  const verified = new Set<string>();
  for (const [i, k] of kinds.entries()) {
    const rows = results[i];
    if (!rows) {
      warnings.push("GitHub search failed for " + k + ".");
      continue;
    }
    if (rows.length >= 100)
      warnings.push(
        "Only the 100 most recently updated " +
          k +
          " results across GitHub were searched.",
      );
    for (const row of rows) {
      const match =
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/[1-9]\d*$/.exec(
          row.url,
        );
      if (!match || match[2] !== (k === "reviews" ? "pull" : "issues"))
        continue;
      const key = match[1]!.toLowerCase();
      const id = origins.get(key);
      if (id === undefined || skipped.has(key)) continue;
      const project = id && v.registry.get(id);
      if (
        !project ||
        v.project(project.id).stale ||
        (!verified.has(key) && repository(project.path)?.toLowerCase() !== key)
      ) {
        skipped.add(key);
        continue;
      }
      verified.add(key);
      items.push({
        projectId: project.id,
        project: clean(project.name),
        kind: k,
        url: row.url,
        title: clean(row.title).replace(/\s+/g, " "),
      });
    }
  }
  for (const name of skipped)
    warnings.push(
      "Skipped ambiguous, changed or unavailable checkout for " + name + ".",
    );
  return result;
}
