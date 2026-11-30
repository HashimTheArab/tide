import {
  appendFileSync,
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";

import { diskPath } from "@tide-ota/protocol";

import type { DataPoint } from "../../server/src/core/analytics.ts";
import { bundlePoint, deviceCheckPoint, manifestPoint } from "../../server/src/core/analytics.ts";
import { dashboard } from "../src/dashboard.ts";
import { republish, rollback } from "../src/publish-rollback.ts";
import { publish } from "../src/publish.ts";
import { FAKE_ACCOUNT, FAKE_TOKEN, startFakeSqlApi } from "./fake-sql-api.ts";
import { run as bin, tempRoot } from "./helpers.ts";
import {
  EXPORT,
  MAIN,
  artifact,
  env,
  signedManifest,
  diskObjects,
  useFixture,
} from "./publish-fixture.ts";

useFixture();

const ANALYTICS = { TIDE_ANALYTICS_ACCOUNT_ID: FAKE_ACCOUNT, TIDE_ANALYTICS_TOKEN: FAKE_TOKEN };
const COMMIT = "c0ffee".padEnd(40, "0");
const EMBEDDED = "6e0c1b9a-3f7d-4a2e-8b5c-9d1e2f3a4b5c";
const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};
type Command = typeof publish;

/** Runs a writer, failing the test unless it exits 0. */
async function write(command: Command, args: string[], store: Record<string, string>) {
  const { err, io: streams } = io();
  expect(await command(args, env(store), streams)).toBe(0);
  expect(err).toEqual([]);
}

/** An export for one platform; `b` changes its bundle, so its update cannot pass for the other's. */
function exportOf(platform: "ios" | "android", b = false): string {
  let dist = EXPORT;
  if (b) {
    dist = join(tempRoot(), "export");
    cpSync(EXPORT, dist, { recursive: true });
    appendFileSync(
      join(dist, "_expo", "static", "js", platform, `index-${platform}.hbc`),
      "// B\n",
    );
  }
  return artifact({ dist, fields: { platforms: { [platform]: { runtimeVersion: "1.0.0" } } } });
}

/**
 * A bucket where main/ios published A, then B, then rolled back to A (as C); main/android rolls a second update out
 * to 25%; beta/ios was promoted from A and then rolled back to the embedded update.
 */
async function history() {
  const root = tempRoot();
  const store = { TIDE_DISK_DIR: root };
  const updateOf = async (key: string) => (await signedManifest(diskObjects(root), key)).manifest;
  const text = ["--message", "First <b>build</b>", "--commit", COMMIT];
  await write(publish, ["--channel", "main", "--from", exportOf("ios"), ...text], store);
  const a = await updateOf("reply/main/1.0.0/ios");
  await write(publish, ["--channel", "main", "--from", exportOf("ios", true)], store);
  const b = await updateOf("reply/main/1.0.0/ios");
  await write(rollback, ["--to", a.id, "--message", "Back to the first build"], store);
  const c = await updateOf("reply/main/1.0.0/ios");
  await write(publish, ["--channel", "main", "--from", exportOf("android")], store);
  const live = await updateOf("reply/main/1.0.0/android");
  await write(
    publish,
    ["--channel", "main", "--from", exportOf("android", true), "--rollout", "25"],
    store,
  );
  const bundles = [...diskObjects(root).keys()].filter((k) => k.startsWith("bundles/"));
  await write(republish, [a.id, "--channel", "beta"], store);
  const promoted = await updateOf("reply/beta/1.0.0/ios");
  const embedded = [
    "--embedded",
    "--channel",
    "beta",
    "--runtime-version",
    "1.0.0",
    "--platform",
    "ios",
  ];
  await write(rollback, embedded, store);
  return {
    root,
    a,
    b,
    c,
    live,
    promoted,
    bundleOfB: b.launchAsset.url.split("/").at(-1) ?? "",
    bundles,
  };
}

/** The devices point the Worker writes for an install's check (design.md, Devices dataset). */
const check = (
  token: string,
  running: string,
  { failed = [] as string[], fatal = false, channel = "main", platform = "ios" as const } = {},
): DataPoint => {
  const headers: Record<string, string | undefined> = {
    "expo-current-update-id": running,
    "expo-recent-failed-update-ids": failed.map((id) => `"${id}"`).join(", ") || undefined,
    "expo-fatal-error": fatal ? "Error: boom" : undefined,
  };
  const point = manifestPoint("manifest", "none", platform, channel, "1.0.0", (n) => headers[n]);
  return deviceCheckPoint(token.padEnd(16, "0"), point);
};

/** Runs the command and returns its exit code, stdout, stderr and the page it wrote, if any. */
async function run(store: Record<string, string>, origin?: string, args: string[] = []) {
  const out = join(tempRoot(), "page.html");
  const { out: stdout, err, io: streams } = io();
  const code = await dashboard(
    ["--out", out, ...args],
    store,
    streams,
    origin === undefined ? {} : { origin },
  );
  const html = existsSync(out) ? readFileSync(out, "utf8") : undefined;
  return { code, stdout, err, html, out };
}

/** The table row naming `id`. */
function row(html: string, id: string): string {
  const at = html.indexOf(`mono">${id}`);
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<tr>", at), html.indexOf("</tr>", at));
}

describe("tide dashboard", () => {
  test("every update shows its message, commit, date and state, and the page is the owner's only", async () => {
    const h = await history();
    // A note another writer mangled is left out and counted.
    writeFileSync(
      join(h.root, "notes", `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.json`),
      "{}",
    );
    const { code, stdout, err, html, out } = await run({ TIDE_DISK_DIR: h.root });
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(stdout).toEqual([out]);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    if (html === undefined) throw new Error("no page");

    const a = row(html, h.a.id);
    expect(a).toContain("First &#60;b&#62;build&#60;/b&#62;");
    expect(a).not.toContain("<b>");
    expect(a).toContain(`title="${COMMIT}">c0ffee0<`);
    expect(a).toContain(h.a.createdAt.slice(0, 16).replace("T", " "));
    expect(a).toContain(">Replaced<");
    expect(row(html, h.b.id)).toContain(">Rolled back<");
    const c = row(html, h.c.id);
    expect(c).toContain(">Live<");
    expect(c).toContain("Back to the first build");
    expect(c).toContain(`rolls back to ${h.a.id.slice(0, 8)}`);
    expect(row(html, h.live.id)).toContain(">Live<");
    expect(html).toMatch(/>Rolling out 25%</);
    expect(row(html, h.promoted.id)).toContain(">Rolled back<");
    expect(html).toContain("Serving the embedded update (rolled back)");
    expect(html).toContain("No analytics: set TIDE_ANALYTICS_ACCOUNT_ID and TIDE_ANALYTICS_TOKEN");
    expect(html).toContain("Left out 1 unreadable record.");
    // A static page: no script runs, and nothing loads from elsewhere.
    expect(html).not.toMatch(/<script|src=|href=/);
  });

  test("installs are distinct per day, failures and crashes count install-days, and patches show their saving", async () => {
    const h = await history();
    const api = await startFakeSqlApi();
    onTestFinished(() => api.close());
    for (const [token, hoursAgo] of [
      ["a1", 0],
      ["a2", 0],
      ["a3", 0],
      ["a1", 24],
      ["a2", 24],
    ] as const) {
      api.write(check(token, h.c.id), 1, hoursAgo, "tide_devices");
    }
    api.write(check("a1", h.c.id), 3, 0, "tide_devices"); // The same install again: still one.
    api.write(check("a1", h.c.id, { failed: [h.b.id] }), 1, 0, "tide_devices");
    api.write(check("a2", h.c.id, { failed: [h.b.id, h.a.id] }), 1, 24, "tide_devices");
    api.write(check("b4", h.b.id, { fatal: true }), 1, 0, "tide_devices");
    api.write(check("e5", EMBEDDED), 1, 0, "tide_devices");
    const token = "b4".padEnd(16, "0");
    api.write(bundlePoint(token, h.bundleOfB, true, 100, 1000), 2, 0, "tide_devices");
    api.write(bundlePoint(token, h.bundleOfB, false, 1000, 1000), 1, 0, "tide_devices");

    const { code, err, html } = await run({ TIDE_DISK_DIR: h.root, ...ANALYTICS }, api.origin);
    expect({ code, err }).toEqual({ code: 0, err: [] });
    if (html === undefined) throw new Error("no page");
    const cells = (id: string) =>
      [...row(html, id).matchAll(/<td class="num">([^<]*)/g)].map((m) => m[1]);
    // Installs on the latest day, failed, crashed, saved.
    expect(cells(h.c.id)).toEqual(["3", "0", "0", ""]);
    expect(cells(h.b.id)).toEqual(["1", "2", "1", "1.8 kB"]);
    expect(row(html, h.b.id)).toContain("2 of 3 downloads");
    expect(cells(h.a.id)).toEqual(["0", "1", "0", ""]);
    expect(html).toContain("Embedded builds and updates from other buckets (1 ID)");
    expect(api.sql.every((q) => q.includes("FROM tide_devices\n"))).toBe(true);
    // A token reaches the page only as a count.
    expect(html).not.toContain("a1".padEnd(16, "0"));
  });

  test("a page written over an existing file is the owner's only", async () => {
    const h = await history();
    const out = join(tempRoot(), "page.html");
    writeFileSync(out, "old", { mode: 0o644 });
    const { err, io: streams } = io();
    expect(await dashboard(["--out", out], { TIDE_DISK_DIR: h.root }, streams)).toBe(0);
    expect(err).toEqual([]);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readFileSync(out, "utf8")).toContain(h.c.id);
  });

  test("a pointer that cannot be read writes no page", async () => {
    const h = await history();
    const pointer = join(h.root, diskPath("reply/main/1.0.0/ios"));
    rmSync(pointer);
    symlinkSync(pointer, pointer); // Opening it fails with ELOOP.
    const { code, err, html } = await run({ TIDE_DISK_DIR: h.root });
    expect({ code, html }).toEqual({ code: 1, html: undefined });
    expect(err).toEqual([`tide: disk bucket ${h.root} failed: ELOOP`]);
  });

  test("every query and the chart cover the same whole UTC days, ending today", async () => {
    const h = await history();
    const api = await startFakeSqlApi();
    onTestFinished(() => api.close());
    api.write(check("a1", h.c.id), 1, 48, "tide_devices");
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const { code, err, html } = await run({ TIDE_DISK_DIR: h.root, ...ANALYTICS }, api.origin, [
      "--window",
      "3d",
    ]);
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(api.sql).toHaveLength(3);
    for (const q of api.sql) expect(q).toContain(`timestamp >= toDateTime('${day(2)} 00:00:00')`);
    expect(html).toContain(`<text x="0" y="153">${day(2)}</text>`);
    expect(html).toContain(`text-anchor="end">${day(0)}</text>`);
    // A stacked total can count an install under two updates, so it is not called installs.
    expect(html).toContain("1 on the busiest day, summed over updates");
    expect(html).toContain("counts under each");
    expect(html).toContain("Analytics Engine samples");
  });

  test("the bin writes the page under the caller's directory and prints its path", async () => {
    const h = await history();
    const cwd = tempRoot();
    const result = await bin(
      MAIN,
      ["dashboard", "--out", "updates.html"],
      { TIDE_DISK_DIR: h.root },
      cwd,
    );
    expect(result).toEqual({ code: 0, stdout: `${join(cwd, "updates.html")}\n`, stderr: "" });
    expect(readFileSync(join(cwd, "updates.html"), "utf8")).toContain(h.c.id);
  });

  test("an unusable analytics reply writes no page", async () => {
    const h = await history();
    const api = await startFakeSqlApi();
    onTestFinished(() => api.close());
    api.fault({ reply: '{"data":[{"day":"yesterday"}]}' });
    const { code, err, html } = await run({ TIDE_DISK_DIR: h.root, ...ANALYTICS }, api.origin);
    expect({ code, err, html }).toEqual({
      code: 5,
      err: ["tide: the SQL API's reply has an invalid channel"],
      html: undefined,
    });
  });

  test.each<[string[], Record<string, string>, string]>([
    [[], {}, "--out is required; usage: tide dashboard --out <file.html> [--window <n>d]"],
    [["--out", "x.html", "--window", "90d"], {}, "--window must be 1d to 89d"],
    [
      ["--out", "x.html"],
      { TIDE_DEVICES_DATASET: "a b" },
      "TIDE_DEVICES_DATASET must be 1 to 64 letters, digits and _, not starting with a digit",
    ],
    [
      ["--out", "x.html"],
      { TIDE_ANALYTICS_TOKEN: FAKE_TOKEN },
      "TIDE_ANALYTICS_ACCOUNT_ID and TIDE_ANALYTICS_TOKEN are required",
    ],
  ])("%j is a usage error before anything is read", async (args, extra, message) => {
    const { err, io: streams } = io();
    expect(await dashboard(args, { TIDE_DISK_DIR: tempRoot(), ...extra }, streams)).toBe(2);
    expect(err).toEqual([`tide: ${message}`]);
  });
});
