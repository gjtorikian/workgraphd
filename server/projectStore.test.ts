import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestIssues, ProjectStore } from "./projectStore.ts";
import { Registry } from "./registry.ts";
import { closeAllStores, createIssue, patchIssue } from "./store.ts";
import {
  lease,
  lifecycle,
  scratch,
  seed,
  sql,
  writeElsewhere,
  type Scratch,
} from "./testStore.ts";
import { normalizeIssue } from "./normalize.ts";

let tmp: Scratch;
let registry: Registry;
let changed: string[];

beforeEach(async () => {
  tmp = scratch();
  registry = new Registry(path.join(tmp.root, "registry.json"));
  await registry.load();
  changed = [];
});

afterEach(() => {
  tmp.cleanup();
});

/** A watched repo and a store over the registry. Nothing is read yet. */
async function watch(...names: string[]) {
  const ids: string[] = [];
  const dirs: string[] = [];
  for (const name of names) {
    const dir = tmp.repo(name);
    dirs.push(dir);
    ids.push((await registry.add(dir)).id);
  }
  const store = new ProjectStore(registry, (id) => changed.push(id));
  return { store, ids, dirs, id: ids[0]!, dir: dirs[0]! };
}

describe("reading", () => {
  it("reads every watched repo at start and says each one changed", async () => {
    const { store, ids, dirs } = await watch("a", "b");
    seed(dirs[0]!, { title: "in a" });

    store.start();
    store.stop();

    expect(changed).toEqual(ids);
    expect(store.issuesCached(ids[0]!).map((i) => i.title)).toEqual(["in a"]);
    expect(store.issuesCached(ids[1]!)).toEqual([]);
  });

  // A repo nobody has given work to is not broken, and must not look it.
  it("reports a repo with no store as empty, not as an error", async () => {
    const { store, id } = await watch("fresh");
    store.sync();
    expect(store.summary(id)).toMatchObject({
      error: null,
      hasStore: false,
      counts: { total: 0 },
    });
  });

  it("reports a registered directory that is gone", async () => {
    const { store, id, dir } = await watch("doomed");
    seed(dir);
    store.sync();
    fs.rmSync(dir, { recursive: true });
    changed.length = 0;

    store.poll();

    expect(store.summary(id)).toMatchObject({
      error: "directory missing",
      hasStore: false,
    });
    expect(changed).toEqual([id]);
  });

  it("keeps the last good issues visible behind a read error", async () => {
    const { store, id, dir } = await watch("flaky");
    seed(dir, { title: "still here" });
    store.sync();
    // A store this UI must not touch: stamped by a newer pi-workgraph.
    sql(dir, "UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    // The guard runs when a store is opened, so reopen as a restart would.
    closeAllStores();

    store.refresh(id);

    const summary = store.summary(id)!;
    expect(summary.error).toContain("version 99");
    expect(store.issuesCached(id).map((i) => i.title)).toEqual(["still here"]);
  });

  it("counts issues by column and live leases", async () => {
    const { store, id, dir } = await watch("counted");
    seed(dir);
    seed(dir, { metadata: lifecycle("ready") });
    seed(dir, {
      status: "in_progress",
      metadata: { ...lifecycle("implementing"), ...lease() },
    });
    seed(dir, { status: "closed", metadata: lifecycle("accepted") });
    store.sync();

    const summary = store.summary(id)!;
    expect(summary.counts.total).toBe(4);
    expect(summary.counts.byColumn).toMatchObject({
      draft: 1,
      ready: 1,
      working: 1,
      done: 1,
    });
    expect(summary.activeAgents).toBe(1);
    expect(summary.hasStore).toBe(true);
  });
});

describe("following a repo's store", () => {
  // The whole design: a coordinator is another process, and its commit must
  // reach the board without anyone re-reading on a guess.
  it("picks up another process's write on the next poll", async () => {
    const { store, id, dir } = await watch("live");
    const issue = seed(dir, { metadata: lifecycle("ready") });
    store.sync();
    changed.length = 0;

    writeElsewhere(dir, issue, { workgraph_phase: "implementing" });
    store.poll();

    expect(changed).toEqual([id]);
    expect(store.issuesCached(id)[0]!.phase).toBe("implementing");
  });

  it("refreshes the inspected project without polling unrelated stores", async () => {
    const { store, ids, dirs } = await watch("one", "two");
    const issues = dirs.map((dir) =>
      seed(dir, { metadata: lifecycle("ready") }),
    );
    store.sync();
    changed.length = 0;
    dirs.forEach((dir, i) =>
      writeElsewhere(dir, issues[i]!, { workgraph_phase: "implementing" }),
    );
    store.poll(ids[0]);
    expect(changed).toEqual([ids[0]]);
    store.poll();
    expect(changed).toEqual(ids);
  });

  it("does nothing on a poll when nothing moved", async () => {
    const { store, dir } = await watch("quiet");
    seed(dir);
    store.sync();
    changed.length = 0;

    store.poll();
    store.poll();

    expect(changed).toEqual([]);
  });

  // Not every commit changes an issue: pi-workgraph also keeps settings in
  // this database, and a write can set a value to what it already was.
  // Telling every client to refetch for that is noise.
  it("stays quiet about a commit that leaves every issue as it was", async () => {
    const { store, id, dir } = await watch("heartbeat");
    const issue = seed(dir, { metadata: { ...lifecycle("ready") } });
    store.sync();
    const before = store.issuesCached(id)[0]!;
    changed.length = 0;

    // Same value, new commit: the store moved, the content did not.
    sql(dir, `UPDATE issues SET title = title WHERE id = '${issue}'`);
    store.poll();

    expect(changed).toEqual([]);
    expect(store.issuesCached(id)[0]).toEqual(before);
  });

  it("notices the first issue in a repo that had no store", async () => {
    const { store, id, dir } = await watch("born");
    store.sync();
    changed.length = 0;
    store.poll();
    expect(changed).toEqual([]);

    // A coordinator (or `workgraph_init`) creates the store.
    createIssue(dir, { title: "first" });
    store.poll();

    expect(changed).toEqual([id]);
    expect(store.summary(id)).toMatchObject({
      hasStore: true,
      counts: { total: 1 },
    });
  });

  it("recovers on its own once a failing repo is readable again", async () => {
    const { store, id, dir } = await watch("returns");
    seed(dir);
    store.sync();
    const parked = `${dir}.parked`;
    fs.renameSync(dir, parked);
    store.poll();
    expect(store.summary(id)!.error).toBe("directory missing");

    fs.renameSync(parked, dir);
    store.poll();

    expect(store.summary(id)).toMatchObject({ error: null, hasStore: true });
    expect(store.issuesCached(id)).toHaveLength(1);
  });

  // This server's own writes do not move the store's change token — it only
  // tracks other processes — so they must be re-read explicitly.
  it("shows this server's own write after a refresh, not before", async () => {
    const { store, id, dir } = await watch("own");
    const issue = seed(dir);
    store.sync();
    changed.length = 0;

    patchIssue(dir, issue, { fields: { title: "renamed here" } });
    store.poll();
    expect(store.issuesCached(id)[0]!.title).not.toBe("renamed here");

    store.refresh(id);
    expect(store.issuesCached(id)[0]!.title).toBe("renamed here");
    expect(changed).toEqual([id]);
  });
});

describe("the registry changing", () => {
  it("reads a newly watched repo and forgets a removed one", async () => {
    const { store, id, dir } = await watch("first");
    seed(dir);
    store.sync();

    const second = tmp.repo("second");
    seed(second, { title: "in second" });
    const added = await registry.add(second);
    await registry.remove(id);
    store.sync();

    expect(store.summaries().map((summary) => summary.id)).toEqual([added.id]);
    expect(store.issuesCached(id)).toEqual([]);
    expect(store.issuesCached(added.id)).toHaveLength(1);
  });
});

describe("pull request observations", () => {
  it("attaches a cached PR status and announces only a real change", async () => {
    const dir = tmp.repo("with-pr");
    const { id } = await registry.add(dir);
    seed(dir, {
      status: "closed",
      metadata: lifecycle("accepted", {
        workgraph_finalization_result: JSON.stringify({
          data: { prUrl: "https://github.com/acme/site/pull/7" },
        }),
      }),
    });
    let state: "OPEN" | "MERGED" = "OPEN";
    const store = new ProjectStore(
      registry,
      (project) => changed.push(project),
      () => ({
        url: "https://github.com/acme/site/pull/7",
        state,
        mergedAt: state === "MERGED" ? "2026-11-19T00:00:00Z" : null,
        checkedAt: "2026-11-19T00:00:00Z",
      }),
    );
    store.sync();
    expect(store.issuesCached(id)[0]!.pullRequest?.state).toBe("OPEN");
    changed.length = 0;

    store.pullRequestsChanged(id);
    expect(changed).toEqual([]);

    state = "MERGED";
    store.pullRequestsChanged(id);
    expect(changed).toEqual([id]);
    expect(store.issuesCached(id)[0]!.pullRequest?.state).toBe("MERGED");
  });
});

describe("digestIssues", () => {
  const issue = (metadata: Record<string, unknown>) =>
    normalizeIssue(
      {
        id: "x-1",
        title: "t",
        status: "open",
        priority: 2,
        issue_type: "task",
        created_at: "2026-08-19T10:00:00Z",
        updated_at: "2026-08-19T10:00:00Z",
        metadata,
      },
      Date.parse("2026-08-19T12:00:00Z"),
    );

  // `live` is a function of the clock. In the digest, every read near an
  // expiry would look like a change.
  it("ignores lease liveness, which is only the clock moving", () => {
    const held = lease("run/1", 60_000);
    const live = issue(held);
    const lapsed = {
      ...live,
      lease: { ...live.lease!, live: !live.lease!.live },
    };
    expect(digestIssues([live])).toBe(digestIssues([lapsed]));
  });

  it("is independent of order and sensitive to content", () => {
    const a = { ...issue({}), id: "a" };
    const b = { ...issue({}), id: "b" };
    expect(digestIssues([a, b])).toBe(digestIssues([b, a]));
    expect(digestIssues([a])).not.toBe(
      digestIssues([{ ...a, title: "other" }]),
    );
  });
});
