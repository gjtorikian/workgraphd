import { execFileSync } from "node:child_process";
import { unresolved, verifyMerge, resolveVerified } from "./v1/reconcile.ts";
import { parseLease } from "./normalize.ts";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  coerceFile,
  registryPath,
  Registry,
  type RegistryEntry,
} from "./registry.ts";
import { findDatabase, SCHEMA_VERSION } from "./store.ts";
import { mimeForName, writeAttachment } from "./attachments.ts";
const config = path.dirname(registryPath());
const state = process.env.WORKGRAPHD_STATE_DIR!;
const locks: DatabaseSync[] = [];
export function lock(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, "owner.lock"));
  try {
    db.exec("BEGIN EXCLUSIVE");
    locks.push(db);
  } catch {
    db.close();
    throw Error("Profile busy. Drain the running supervisor first.");
  }
}
export function release() {
  while (locks.length) locks.pop()!.close();
}
export function profile(port: number) {
  lock(config);
  lock(state);
  const tokenPath = path.join(config, "token");
  if (!fs.existsSync(tokenPath))
    fs.writeFileSync(tokenPath, randomBytes(32).toString("hex") + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  const stat = fs.lstatSync(tokenPath);
  if (!stat.isFile() || stat.uid !== process.getuid!() || stat.mode & 0o077)
    throw Error("Unsafe token permissions");
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  if (token.length < 32) throw Error("Invalid profile token");
  const id = path.join(state, "host-id");
  if (!fs.existsSync(id))
    fs.writeFileSync(id, randomUUID(), { flag: "wx", mode: 0o600 });
  const hostId = fs.readFileSync(id, "utf8").trim();
  const profile = {
    hostId,
    endpoint: "http://127.0.0.1:" + port + "/api/v1",
    tokenPath,
  };
  const file = path.join(config, "profile.json");
  if (
    fs.existsSync(file) &&
    JSON.parse(fs.readFileSync(file, "utf8")).hostId !== hostId
  )
    throw Error("State directory does not match this host");
  return {
    ...profile,
    token,
    instanceId: randomUUID(),
    bind: () => save(file, profile),
  };
}
function save(file: string, value: unknown) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  fs.renameSync(tmp, file);
}
export function validate(file = registryPath(), active = false) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const data = coerceFile(parsed);
  if (
    parsed?.version !== 1 ||
    !Array.isArray(parsed.projects) ||
    Object.keys(parsed).some(
      (k) => !isDeepStrictEqual(parsed[k], data[k as keyof typeof data]),
    )
  )
    throw Error(
      "Registry would lose data during load. Check the schema and project settings.",
    );
  validateProjects(data.projects, active);
  return data;
}
export function insideSandbox(root: string) {
  const sandbox = process.env.WORKGRAPHD_SANDBOX;
  return (
    !!sandbox &&
    [root, findDatabase(root) || root].every((file) =>
      fs.realpathSync(file).startsWith(fs.realpathSync(sandbox) + path.sep),
    )
  );
}
export function validateProjects(projects: RegistryEntry[], active: boolean) {
  const ids = new Set(),
    paths = new Set(),
    stores = new Set();
  for (const p of projects) {
    if (!/^[^\s/\x00-\x1f]+$/.test(p.id) || ids.has(p.id))
      throw Error("Invalid or duplicate project ID");
    ids.add(p.id);
    if (!fs.existsSync(p.path) && !active) continue;
    const root = fs.realpathSync(p.path);
    if (!fs.statSync(root).isDirectory() || paths.has(root))
      throw Error("Duplicate or invalid repository");
    paths.add(root);
    const database = findDatabase(root);
    if (database) {
      const st = fs.statSync(database),
        key = st.dev + ":" + st.ino;
      if (stores.has(key)) throw Error("Duplicate work store");
      stores.add(key);
      if (active) {
        const db = new DatabaseSync(database, { readOnly: true });
        try {
          if (
            Number(
              db
                .prepare("SELECT value FROM meta WHERE key='schema_version'")
                .get()?.value,
            ) !== SCHEMA_VERSION
          )
            throw Error("Incompatible store " + p.id);
          db.prepare("SELECT metadata FROM issues LIMIT 1").get();
        } finally {
          db.close();
        }
      }
    }
  }
}
export async function admin(cmd: string, args: string[]) {
  const [sub, id, name] = args;
  // A verified resolution is safe with a live supervisor, including hosts
  // predating the v1 reconcile command. Never instantiate Journal here: its
  // startup recovery would mark other clients' pending commands unknown.
  if (cmd === "reconcile" && sub && id === "--github") {
    if (args.length > 3 || (name && name !== "--preview"))
      throw Error("reconcile UUID --github [--preview]");
    const profilePath = path.join(config, "profile.json");
    const snapshot = JSON.parse(
      execFileSync(
        "workg",
        ["--profile", profilePath, "inbox", "--all", "--json"],
        {
          encoding: "utf8",
          timeout: 35000,
          maxBuffer: 16 * 1024 * 1024,
        },
      ),
    );
    const hostId = fs.readFileSync(path.join(state, "host-id"), "utf8").trim();
    if (!hostId || snapshot.hostId !== hostId) throw Error("Work host changed");
    const file = path.join(state, "state.db");
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid?.())
      throw Error("Invalid host database");
    const db = new DatabaseSync(file, { readOnly: name === "--preview" });
    try {
      db.exec("PRAGMA busy_timeout=3000");
      const record = unresolved(db, sub, hostId);
      const verified = await verifyMerge(state, record, snapshot.issues);
      if (!name) resolveVerified(db, record, verified.evidence);
      console.log((name ? "Preview · " : "Reconciled · ") + verified.evidence);
    } finally {
      db.close();
    }
    return;
  }
  lock(config);
  try {
    const file = registryPath();
    if (cmd === "config" && sub === "stage" && id) {
      if (fs.existsSync(file)) throw Error("Profile already exists");
      save(file, validate(path.resolve(id, "registry.json")));
      const cache = path.resolve(id, "pull-requests.json");
      if (fs.existsSync(cache))
        save(
          path.join(config, "pull-requests.json"),
          JSON.parse(fs.readFileSync(cache, "utf8")),
        );
      return;
    }
    if (!fs.existsSync(file) && cmd === "project" && sub === "add")
      save(file, coerceFile({ projects: [] }));
    const data = validate(),
      r = new Registry();
    process.env.WORKGRAPHD_MODE = "admin";
    await r.load();
    if (cmd === "config") {
      if (sub === "export") return console.log(JSON.stringify(data, null, 2));
      if ((sub === "check" || sub === "apply") && id) {
        const next = validate(id, true);
        console.log(
          "Changed sections",
          Object.keys(next)
            .filter(
              (k) =>
                !isDeepStrictEqual(
                  data[k as keyof typeof data],
                  next[k as keyof typeof next],
                ),
            )
            .join(", ") || "none",
        );
        if (sub === "apply") {
          save(file + ".bak", data);
          save(file, next);
          console.log("Start supervisor to load the applied settings.");
        }
        return;
      }
    }
    if (cmd === "project" && id) {
      if (sub === "add") {
        const root = fs.realpathSync(id);
        if (!fs.statSync(root).isDirectory())
          throw Error("Expected a directory");
        if (r.findByPath(root)) throw Error("Already registered");
        console.log(JSON.stringify(await r.add(root, name)));
        return;
      }
      if (!r.get(id)) throw Error("Unknown project");
      if (sub === "pause" || sub === "unpause") {
        lock(state);
        const db = new DatabaseSync(path.join(state, "state.db"));
        try {
          db.exec("CREATE TABLE IF NOT EXISTS stops(id TEXT PRIMARY KEY)");
          db.prepare(
            sub === "pause"
              ? "INSERT OR IGNORE INTO stops VALUES(?)"
              : "DELETE FROM stops WHERE id=?",
          ).run(id);
        } finally {
          db.close();
        }
        return;
      }
      if (sub === "remove") {
        await r.remove(id);
        return;
      }
      if (sub === "group" && name) {
        const layout = r.getLayout();
        for (const s of layout.sections)
          s.projectIds = s.projectIds.filter((i) => i !== id);
        const section = layout.sections.find((s) => s.name === name);
        if (section) section.projectIds.push(id);
        else
          layout.sections.push({
            id: randomUUID(),
            name,
            projectIds: [id],
            collapsed: false,
          });
        await r.setLayout(layout);
        return;
      }
    }
    if (cmd === "attachment" && sub === "add" && name && id) {
      const p = r.get(id),
        st = fs.lstatSync(name);
      if (
        !p ||
        !st.isFile() ||
        st.uid !== process.getuid!() ||
        st.size > 10 * 1024 * 1024
      )
        throw Error("Expected an owned image under 10 MiB");
      for (const rel of [".workgraph", ".workgraph/attachments"]) {
        const dir = path.join(p.path, rel);
        if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink())
          throw Error("Unsafe attachments directory");
      }
      const data = fs.readFileSync(name);
      const mime =
        data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
          ? "image/png"
          : data.subarray(0, 3).toString("hex") === "ffd8ff"
            ? "image/jpeg"
            : /^GIF8[79]a/.test(data.subarray(0, 6).toString())
              ? "image/gif"
              : data.subarray(0, 4).toString() === "RIFF" &&
                  data.subarray(8, 12).toString() === "WEBP"
                ? "image/webp"
                : null;
      if (!mime || mime !== mimeForName(name)) throw Error("Invalid image");
      console.log(
        "![](" +
          (await writeAttachment(p.path, path.basename(name), mime, data))
            .markdownPath +
          ")",
      );
      return;
    }
    if (cmd === "inspect" || (cmd === "backup" && sub)) {
      const dest = cmd === "backup" ? path.resolve(sub!) : undefined;
      if (dest) {
        fs.mkdirSync(dest, { mode: 0o700 });
        for (const f of ["registry.json", "pull-requests.json"])
          if (fs.existsSync(path.join(config, f)))
            fs.copyFileSync(path.join(config, f), path.join(dest, f));
      }
      const inventory = [];
      for (const p of data.projects) {
        const file = findDatabase(p.path);
        if (!file) {
          inventory.push({ projectId: p.id, store: false });
          continue;
        }
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          if (dest) {
            const out = path.join(dest, encodeURIComponent(p.id) + ".db");
            await backup(db, out);
            const check = new DatabaseSync(out, { readOnly: true });
            try {
              if (
                check.prepare("pragma integrity_check").get()
                  ?.integrity_check !== "ok"
              )
                throw Error("Corrupt backup");
            } finally {
              check.close();
            }
          }
          let issues = 0,
            leases = 0,
            expired = 0;
          const now = Date.now();
          for (const row of db
            .prepare("SELECT metadata FROM issues")
            .iterate()) {
            issues++;
            const lease = parseLease(
              JSON.parse(String(row.metadata || "{}")) || {},
              now,
            );
            if (lease) lease.live ? leases++ : expired++;
          }
          inventory.push({
            projectId: p.id,
            store: true,
            issues,
            leases,
            expired,
          });
        } finally {
          db.close();
        }
      }
      if (dest) save(path.join(dest, "inventory.json"), inventory);
      console.log(JSON.stringify(inventory));
      return;
    }
    if (cmd === "reconcile" && sub && id?.trim()) {
      lock(state);
      const db = new DatabaseSync(path.join(state, "state.db"));
      try {
        if (
          !db
            .prepare(
              "UPDATE receipts SET resolution=? WHERE id=? AND resolution IS NULL AND json_extract(body,'$.state')='unknown'",
            )
            .run(args.slice(1).join(" ").slice(0, 1024), sub).changes
        )
          throw Error("No unresolved receipt");
      } finally {
        db.close();
      }
      return;
    }
    throw Error("Invalid arguments. See workgraphd --help");
  } finally {
    release();
  }
}
