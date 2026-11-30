import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  MAX_IDENTITIES_BYTES,
  NO_UPDATE_KEY,
  UUID,
  contentKey,
  diskPath,
} from "@tide-ota/protocol";

import type { Bucket } from "./bucket.ts";
import type { Env } from "./keys.ts";
import type { NoteText, ReleaseRecord } from "./publish-record.ts";
import type { SqlApi } from "./stats.ts";
import type { Entry } from "./status.ts";
import { BucketError } from "./bucket.ts";
import { member, read } from "./keys.ts";
import { PublishError, RECORD_PREFIX, readReleaseRecord } from "./publish-record.ts";
import { SQL_IDENTIFIER, STATS_EXIT, StatsFailure, apiOf, send } from "./stats.ts";
import { checkPointer, isTime } from "./status.ts";
import { bucketFromEnv } from "./storage.ts";

export const DASHBOARD_USAGE = "usage: tide dashboard --out <file.html> [--window <n>d]";

const DEVICES = "TIDE_DEVICES_DATASET";
const DEFAULT_DEVICES = "tide_devices";
const DEFAULT_DAYS = 30;
const MAX_DAYS = 89; // Analytics Engine keeps three months, the shortest 89 days.
const MAX_ROWS = 10_000;
const MAX_REPLY_BYTES = 16 * 1024 * 1024; // 10,001 rows of at most a few hundred bytes.
const TIMEOUT_MS = 30_000;
const WINDOW = /^([1-9]\d?)d$/;
const ID = UUID.source.slice(1, -1);
const UPDATE_ID = new RegExp(`^(?:${ID})?$`);
const FAILED_IDS = new RegExp(`^(?:${ID}(?:,${ID})*)?$`);
const TOKEN = /^[0-9a-f]{16}$/;
const HEX = /^[0-9a-f]{64}$/;
const DAY = /^(\d{4}-\d{2}-\d{2}) 00:00:00$/;
const NAME = /^[A-Za-z0-9._+():-]{1,64}$/;
const COUNT = /^(?:0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A note as `encodeNote` writes it; a rollback to the embedded update also names its pointer and commitTime. */
interface Note extends NoteText {
  readonly rollback?: { readonly pointer: string; readonly commitTime: string };
}

/** One update a pointer has served, from its release record and its note when it has one. */
interface Update {
  readonly id: string;
  readonly time: string;
  readonly bundle: string; // The launch bundle's hex.
  readonly note: Note | undefined;
  readonly restores?: string | undefined; // The earlier update whose bundle this one serves again: a rollback to it.
}

/** A rollback to the embedded update, known only from its note. */
interface Embedded {
  readonly time: string;
}

type Status =
  | { readonly kind: "live" | "replaced" | "rolled back" | "reverted" }
  | { readonly kind: "rolling out"; readonly percent: number };

/** One channel, runtime and platform: the updates it has served, newest first, and what it serves now. */
interface Target {
  readonly key: string;
  readonly channel: string;
  readonly runtime: string;
  readonly platform: string;
  readonly updates: readonly (Update & { readonly status: Status })[];
  readonly serving: string; // What the pointer serves now, in words.
}

/** What Analytics Engine says about the window, by update ID and by bundle hex. */
interface Metrics {
  readonly days: readonly string[];
  // Installs by target key, then update ID ("" for none), then day.
  readonly installs: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, number>>>;
  readonly failed: ReadonlyMap<string, number>; // Install-days that list the update as failed.
  readonly crashed: ReadonlyMap<string, number>; // Install-days that ran it and sent a fatal error.
  readonly bundles: ReadonlyMap<string, { patches: number; full: number; saved: number }>;
  readonly truncated: boolean;
}

/**
 * Writes one self-contained HTML page of every update the bucket's pointers have served, with install counts from the
 * devices dataset when the analytics variables are set. Reads only; exit codes as `tide stats`, and 1 when the bucket
 * cannot be listed.
 */
export async function dashboard(
  args: readonly string[],
  env: Env,
  io: { readonly out: (line: string) => void; readonly err: (line: string) => void },
  options: { readonly origin?: string; readonly now?: () => number } = {},
): Promise<number> {
  try {
    const { out, days, dataset } = configure(args, env);
    let bucket;
    try {
      bucket = bucketFromEnv(env);
    } catch (e) {
      // A configuration message names variables and rules; nothing has been sent.
      throw new StatsFailure("usage", (e as Error).message);
    }
    const api = read(env, "TIDE_ANALYTICS_TOKEN") === undefined ? undefined : apiOf(env);
    const { targets, unreadable } = await history(bucket);
    const now = new Date(options.now?.() ?? Date.now()).toISOString();
    const metrics =
      api === undefined
        ? undefined
        : await analytics(
            api,
            dataset,
            lastDays(days, now),
            options.origin ?? "https://api.cloudflare.com",
          );
    // Owner-only: the page names every update and its message. An existing file keeps its mode, so set it.
    const file = await open(out, "w", 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(page(targets, metrics, { days, now, unreadable }));
    } finally {
      await file.close();
    }
    io.out(out);
    return 0;
  } catch (e) {
    if (e instanceof StatsFailure) {
      io.err(`tide: ${e.message}`);
      return STATS_EXIT[e.failure];
    }
    if (e instanceof BucketError) {
      io.err(`tide: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

function configure(args: readonly string[], env: Env) {
  const usage = (message: string) => new StatsFailure("usage", message);
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { out: { type: "string" }, window: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    throw usage(`unrecognised arguments; ${DASHBOARD_USAGE}`);
  }
  if (values.out === undefined) throw usage(`--out is required; ${DASHBOARD_USAGE}`);
  const days = Number(WINDOW.exec(values.window ?? `${DEFAULT_DAYS}d`)?.[1]);
  if (!(days <= MAX_DAYS)) throw usage(`--window must be 1d to ${MAX_DAYS}d`);
  const dataset = read(env, DEVICES) ?? DEFAULT_DEVICES;
  if (!SQL_IDENTIFIER.test(dataset)) {
    throw usage(`${DEVICES} must be 1 to 64 letters, digits and _, not starting with a digit`);
  }
  return { out: resolve(values.out), days, dataset };
}

/** Reads every release record, note and pointer; an unreadable one is counted, never shown. */
async function history(bucket: Bucket) {
  let unreadable = 0;
  const updates = new Map<string, ReleaseRecord>();
  for (const entry of await bucket.list(RECORD_PREFIX)) {
    try {
      const record = "key" in entry ? await readReleaseRecord(bucket, entry.key) : undefined;
      if (record === undefined) unreadable++;
      else updates.set(record.updateId, record);
    } catch (e) {
      if (!(e instanceof PublishError)) throw e;
      unreadable++;
    }
  }
  const notes = new Map<string, Note>(); // By the ID in the note's key.
  for (const entry of await bucket.list("notes/")) {
    const bytes = "key" in entry ? (await bucket.get(entry.key, 64 * 1024))?.bytes : undefined;
    const note = bytes === undefined ? undefined : noteOf(bytes);
    if (note === undefined || !("key" in entry)) unreadable++;
    else notes.set(entry.key.slice("notes/".length, -".json".length), note);
  }
  const pointers = new Map<string, Entry>();
  for (const entry of await bucket.list("reply/")) {
    if (!("key" in entry) || entry.key === NO_UPDATE_KEY) continue;
    const bytes = (await bucket.get(entry.key, MAX_IDENTITIES_BYTES))?.bytes;
    const pointer = bytes === undefined ? undefined : checkPointer(entry.key, bytes);
    if (pointer === undefined || typeof pointer === "string") unreadable++;
    else pointers.set(entry.key, pointer);
  }
  return { targets: targetsOf(updates, notes, pointers), unreadable };
}

const keyOf = (t: { channel: string; runtimeVersion: string; platform: string }) =>
  `reply/${t.channel}/${t.runtimeVersion}/${t.platform}`;

/** Returns the note `bytes` hold, or undefined when they are not one `encodeNote` writes. */
function noteOf(bytes: Uint8Array): Note | undefined {
  let n: unknown;
  try {
    n = JSON.parse(utf8.decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof n !== "object" || n === null || member(n, "version") !== 1) return undefined;
  const { message, commit, pointer, commitTime } = n as Record<string, unknown>;
  const messageOk = message === null || (typeof message === "string" && message.length <= 4096);
  const commitOk = commit === null || (typeof commit === "string" && COMMIT.test(commit));
  if (!messageOk || !commitOk) return undefined;
  const note = { message, commit } as NoteText;
  if (pointer === undefined && commitTime === undefined) return note;
  if (typeof pointer !== "string" || !pointer.startsWith("reply/") || !isTime(commitTime))
    return undefined;
  try {
    diskPath(pointer);
  } catch {
    return undefined;
  }
  return { ...note, rollback: { pointer, commitTime } };
}

/** Joins records, notes and pointers into one history per target. */
function targetsOf(
  records: ReadonlyMap<string, ReleaseRecord>,
  notes: ReadonlyMap<string, Note>,
  pointers: ReadonlyMap<string, Entry>,
): Target[] {
  const events = new Map<string, (Update | Embedded)[]>();
  const add = (key: string, event: Update | Embedded) => {
    events.set(key, [...(events.get(key) ?? []), event]);
  };
  for (const r of records.values()) {
    const bundle = contentKey(r.launchAsset.hash);
    add(keyOf(r), { id: r.updateId, time: r.createdAt, bundle, note: notes.get(r.updateId) });
  }
  for (const n of notes.values())
    if (n.rollback) add(n.rollback.pointer, { time: n.rollback.commitTime });
  for (const key of pointers.keys()) if (!events.has(key)) events.set(key, []);

  return [...events]
    .map(([key, list]) => {
      const [, channel = "", runtime = "", platform = ""] = key.split("/");
      const { statuses, serving, restored } = statusesOf(list, pointers.get(key));
      const updates = list
        .filter((e): e is Update => "id" in e)
        .map((u) => ({
          ...u,
          restores: restored.get(u.id),
          status: statuses.get(u.id) ?? { kind: "replaced" as const },
        }))
        .sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
      return { key, channel, runtime, platform, updates, serving };
    })
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * Returns each update's status: what replaced it in time order, then what the pointer serves now, which decides the
 * live and rollout states. A rollback to the embedded update, or an update serving an earlier one's bundle again
 * (`rollback --to`), rolls back the update it replaced.
 */
function statusesOf(events: readonly (Update | Embedded)[], pointer: Entry | undefined) {
  const statuses = new Map<string, Status>();
  const restored = new Map<string, string>();
  const sorted = [...events].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  let live: Update | undefined;
  const seen: Update[] = [];
  for (const e of sorted) {
    const first = "id" in e ? seen.find((u) => u.bundle === e.bundle) : undefined;
    const rollback = !("id" in e) || (first !== undefined && e.bundle !== live?.bundle);
    if (rollback && first !== undefined && "id" in e) restored.set(e.id, first.id);
    if (live !== undefined) statuses.set(live.id, { kind: rollback ? "rolled back" : "replaced" });
    live = "id" in e ? e : undefined;
    if ("id" in e) seen.push(e);
  }
  const done = (serving: string) => ({ statuses, serving, restored });
  if (pointer === undefined) return done("nothing: no pointer");
  const { reply } = pointer;
  if (reply.kind === "manifest") {
    statuses.set(reply.updateId, { kind: "live" });
    return done(`update ${reply.updateId}`);
  }
  if (reply.kind === "rollBackToEmbedded") {
    // A rollback by a CLI that wrote no note: the update it replaced was rolled back.
    if (live !== undefined && live.time < (pointer.time ?? "")) {
      statuses.set(live.id, { kind: "rolled back" });
    }
    return done("the embedded update (rolled back)");
  }
  if (reply.kind !== "rollout") return done("nothing");
  const earlier = reply.earlier?.kind === "manifest" ? reply.earlier.updateId : undefined;
  if (earlier !== undefined && reply.percent < 100) statuses.set(earlier, { kind: "live" });
  const side =
    reply.percent === 100
      ? ({ kind: "live" } as const)
      : reply.percent === 0
        ? ({ kind: "reverted" } as const)
        : ({ kind: "rolling out", percent: reply.percent } as const);
  statuses.set(reply.new.updateId, side);
  const rest = earlier ?? (reply.earlier === undefined ? "no update" : "the embedded update");
  return done(
    reply.percent === 100
      ? `update ${reply.new.updateId}`
      : `update ${reply.new.updateId} to ${reply.percent}%, ${rest === earlier ? `update ${rest}` : rest} to the rest`,
  );
}

/** Runs the dashboard's three queries over the devices dataset, from the start of the first of `days`. */
async function analytics(
  api: SqlApi,
  dataset: string,
  days: readonly string[],
  origin: string,
): Promise<Metrics> {
  const query = async (columns: string, where: string, group: string) => {
    const sql = `SELECT ${columns}
FROM ${dataset}
WHERE timestamp >= toDateTime('${days[0]} 00:00:00')
  AND ${where}
GROUP BY ${group}
LIMIT ${MAX_ROWS + 1}
FORMAT JSON`;
    const body = await send(`${origin}${api.path}`, api.token, sql, TIMEOUT_MS, MAX_REPLY_BYTES);
    return rowsOf(body);
  };
  // Counts are as sampled: Analytics Engine can drop rows of an index it holds many of.
  const installs = await query(
    "toStartOfDay(timestamp) AS day, blob8 AS channel, blob3 AS runtime, blob2 AS platform, blob4 AS update_id, count(DISTINCT index1) AS installs",
    "blob1 != 'bundle'",
    "day, channel, runtime, platform, update_id",
  );
  // Few installs fail or crash, so their tokens come back one row each and are counted here.
  const trouble = await query(
    "toStartOfDay(timestamp) AS day, index1 AS token, blob4 AS update_id, blob6 AS failed_ids, max(double1) AS fatal",
    "blob1 != 'bundle' AND (blob6 != '' OR double1 = 1)",
    "day, token, update_id, failed_ids",
  );
  const bundles = await query(
    "blob2 AS bundle, blob3 AS served, SUM(_sample_interval) AS downloads, SUM((double2 - double1) * _sample_interval) AS saved",
    "blob1 = 'bundle'",
    "bundle, served",
  );

  const dayOf = (row: Row) => field(row, "day", DAY).slice(0, 10);
  const byTarget = new Map<string, Map<string, Map<string, number>>>();
  for (const row of installs) {
    const target = `reply/${field(row, "channel", NAME)}/${field(row, "runtime", NAME)}/${field(row, "platform", /^(?:ios|android)$/)}`;
    const update = field(row, "update_id", UPDATE_ID);
    const day = dayOf(row);
    const perUpdate = byTarget.get(target) ?? new Map<string, Map<string, number>>();
    const perDay = perUpdate.get(update) ?? new Map<string, number>();
    perDay.set(day, (perDay.get(day) ?? 0) + count(row, "installs"));
    perUpdate.set(update, perDay);
    byTarget.set(target, perUpdate);
  }
  const failed = new Map<string, Set<string>>();
  const crashed = new Map<string, Set<string>>();
  const mark = (map: Map<string, Set<string>>, id: string, installDay: string) => {
    map.set(id, (map.get(id) ?? new Set()).add(installDay));
  };
  for (const row of trouble) {
    const installDay = `${dayOf(row)} ${field(row, "token", TOKEN)}`;
    for (const id of field(row, "failed_ids", FAILED_IDS).split(","))
      if (id !== "") mark(failed, id, installDay);
    const update = field(row, "update_id", UPDATE_ID);
    if (count(row, "fatal") > 0 && update !== "") mark(crashed, update, installDay);
  }
  const perBundle = new Map<string, { patches: number; full: number; saved: number }>();
  for (const row of bundles) {
    const hex = field(row, "bundle", HEX);
    const served = field(row, "served", /^(?:full|patch)$/);
    const b = perBundle.get(hex) ?? { patches: 0, full: 0, saved: 0 };
    if (served === "patch") {
      b.patches += count(row, "downloads");
      b.saved += count(row, "saved");
    } else b.full += count(row, "downloads");
    perBundle.set(hex, b);
  }
  const sizes = (map: Map<string, Set<string>>) => new Map([...map].map(([k, v]) => [k, v.size]));
  return {
    days,
    installs: byTarget,
    failed: sizes(failed),
    crashed: sizes(crashed),
    bundles: perBundle,
    truncated: [installs, trouble, bundles].some((rows) => rows.length > MAX_ROWS),
  };
}

type Row = Record<string, unknown>;

const unparseable = (problem: string) =>
  new StatsFailure("unparseable", `the SQL API's reply ${problem}`);

function rowsOf(body: Uint8Array): Row[] {
  let data: unknown;
  try {
    data = member(JSON.parse(utf8.decode(body)), "data");
  } catch {
    throw unparseable("is not JSON");
  }
  if (!Array.isArray(data) || !data.every((r) => typeof r === "object" && r !== null)) {
    throw unparseable("has no data rows");
  }
  return data as Row[];
}

function field(row: Row, name: string, valid: RegExp): string {
  const value = member(row, name);
  if (typeof value !== "string" || !valid.test(value)) throw unparseable(`has an invalid ${name}`);
  return value;
}

/** A count sent as a 64-bit integer string, or a whole number. */
function count(row: Row, name: string): number {
  const raw = member(row, name);
  const n = typeof raw === "string" && COUNT.test(raw) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    throw unparseable(`has an invalid ${name}`);
  return n;
}

/** The window's UTC days, oldest first, ending on the day of `now`. */
function lastDays(days: number, now: string): string[] {
  const end = Date.parse(`${now.slice(0, 10)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) =>
    new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

// ---- The page: static HTML with inline SVG; it runs no script.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const bytes = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)} MB`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)} kB`
        : `${n} B`;
const num = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, noun: string) => `${num(n)} ${noun}${n === 1 ? "" : "s"}`;
const PALETTE = ["--c1", "--c2", "--c3", "--c4", "--c5"];

function page(
  targets: readonly Target[],
  metrics: Metrics | undefined,
  { days, now, unreadable }: { days: number; now: string; unreadable: number },
): string {
  const notices = [
    metrics === undefined
      ? "No analytics: set TIDE_ANALYTICS_ACCOUNT_ID and TIDE_ANALYTICS_TOKEN to show installs, failures and patch savings. They come from the Workers devices dataset; the Node server records none."
      : "Installs are distinct per UTC day and update: an install that ran two updates in a day counts under each, so a stacked day can count it twice. No one can follow an install across days. Analytics Engine samples busy data, so counts, failures above all, can miss rare checks.",
    ...(metrics?.truncated
      ? ["Some queries returned more than 10,000 rows, so counts are lower bounds."]
      : []),
    ...(unreadable > 0 ? [`Left out ${plural(unreadable, "unreadable record")}.`] : []),
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Tide updates</title>
<style>${STYLE}</style>
</head>
<body>
<header><h1>Tide updates</h1><p class="muted">Read ${esc(now.slice(0, 16).replace("T", " "))} UTC · last ${days} days</p></header>
${notices.map((n) => `<p class="notice">${esc(n)}</p>`).join("\n")}
${targets.length === 0 ? `<p class="muted">The bucket holds no updates yet.</p>` : ""}
${targets.map((t) => section(t, metrics)).join("\n")}
</body>
</html>
`;
}

function section(t: Target, metrics: Metrics | undefined): string {
  const perUpdate = metrics?.installs.get(t.key) ?? new Map<string, Map<string, number>>();
  const latest = (id: string) => perUpdate.get(id)?.get(metrics?.days.at(-1) ?? "") ?? 0;
  const ranked = [...perUpdate.keys()].sort((a, b) => latest(b) - latest(a));
  const colour = new Map(
    ranked.slice(0, PALETTE.length).map((id, i) => [id, PALETTE[i] ?? "--other"]),
  );
  const known = new Set(t.updates.map((u) => u.id));
  const rows = t.updates.map((u) => {
    const daily = metrics?.days.map((d) => perUpdate.get(u.id)?.get(d) ?? 0) ?? [];
    const saved = metrics?.bundles.get(u.bundle);
    const message = u.note?.message ?? null;
    return `<tr>
<td><span class="dot" style="background:var(${colour.get(u.id) ?? "--other"})"></span>${badge(u.status)}</td>
<td>${message === null ? '<span class="muted">No message</span>' : `<span class="msg">${esc(message)}</span>`}
<div class="muted mono">${esc(u.id)}${u.note?.commit ? ` · <span title="${esc(u.note.commit)}">${esc(u.note.commit.slice(0, 7))}</span>` : ""}${u.restores === undefined ? "" : ` · rolls back to ${esc(u.restores.slice(0, 8))}`}</div></td>
<td class="nowrap">${esc(u.time.slice(0, 16).replace("T", " "))}</td>
${
  metrics === undefined
    ? ""
    : `<td class="num">${num(daily.at(-1) ?? 0)}${spark(daily)}</td>
<td class="num">${num(metrics.failed.get(u.id) ?? 0)}</td>
<td class="num">${num(metrics.crashed.get(u.id) ?? 0)}</td>
<td class="num">${saved === undefined || saved.patches === 0 ? '<span class="muted">—</span>' : `${bytes(saved.saved)}<div class="muted">${num(saved.patches)} of ${num(saved.patches + saved.full)} downloads</div>`}</td>`
}
</tr>`;
  });
  const others = ranked.filter((id) => !known.has(id));
  if (metrics !== undefined && others.length > 0) {
    const daily = metrics.days.map((d) =>
      others.reduce((n, id) => n + (perUpdate.get(id)?.get(d) ?? 0), 0),
    );
    rows.push(`<tr class="muted"><td><span class="dot" style="background:var(--other)"></span>Other</td>
<td>Embedded builds and updates from other buckets (${plural(others.length, "ID")})</td><td></td>
<td class="num">${num(daily.at(-1) ?? 0)}${spark(daily)}</td><td></td><td></td><td></td></tr>`);
  }
  return `<section>
<h2>${esc(t.channel)} <span class="muted">·</span> ${esc(t.runtime)} <span class="muted">·</span> ${esc(t.platform)}</h2>
<p class="muted">Serving ${esc(t.serving)}</p>
${metrics === undefined ? "" : chart(metrics.days, ranked, perUpdate, colour)}
<table>
<thead><tr><th>Status</th><th>Update</th><th>Published (UTC)</th>${metrics === undefined ? "" : "<th class=num>Installs, latest day</th><th class=num>Failed</th><th class=num>Crashed</th><th class=num>Saved by patches</th>"}</tr></thead>
<tbody>
${rows.join("\n") || `<tr><td colspan="7" class="muted">No updates recorded.</td></tr>`}
</tbody>
</table>
</section>`;
}

function badge(s: Status): string {
  const text =
    s.kind === "rolling out"
      ? `Rolling out ${s.percent}%`
      : { live: "Live", replaced: "Replaced", "rolled back": "Rolled back", reverted: "Reverted" }[
          s.kind
        ];
  return `<span class="badge ${s.kind.replace(" ", "-")}">${esc(text)}</span>`;
}

function spark(values: readonly number[]): string {
  const max = Math.max(1, ...values);
  const w = 80;
  const h = 18;
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  const points = values
    .map((v, i) => `${(i * step).toFixed(1)},${(h - (v / max) * h).toFixed(1)}`)
    .join(" ");
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${points}"/></svg>`;
}

/** Stacked daily installs, one band per update with a colour, the rest as one grey band. */
function chart(
  days: readonly string[],
  ranked: readonly string[],
  perUpdate: ReadonlyMap<string, ReadonlyMap<string, number>>,
  colour: ReadonlyMap<string, string>,
): string {
  const w = 720;
  const h = 140;
  const totals = days.map((d) => ranked.reduce((n, id) => n + (perUpdate.get(id)?.get(d) ?? 0), 0));
  const max = Math.max(...totals);
  if (max === 0) return `<p class="muted">No installs checked in during the window.</p>`;
  const top = 18; // Room for the scale above the bars.
  const bar = w / days.length;
  const bands = [...colour.keys(), "other"];
  const bars = days.flatMap((d, i) => {
    let y = h;
    return bands.flatMap((band) => {
      const n =
        band === "other"
          ? ranked
              .filter((id) => !colour.has(id))
              .reduce((s, id) => s + (perUpdate.get(id)?.get(d) ?? 0), 0)
          : (perUpdate.get(band)?.get(d) ?? 0);
      if (n === 0) return [];
      const height = (n / max) * (h - top);
      y -= height;
      const fill = band === "other" ? "--other" : (colour.get(band) ?? "--other");
      return [
        `<rect x="${(i * bar + 1).toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bar - 2).toFixed(1)}" height="${height.toFixed(1)}" style="fill:var(${fill})"><title>${esc(d)}: ${plural(n, "install")}</title></rect>`,
      ];
    });
  });
  return `<figure>
<svg viewBox="0 0 ${w} ${h + 16}" role="img" aria-label="Installs per day by update">${bars.join("")}
<text x="0" y="${h + 13}">${esc(days[0] ?? "")}</text><text x="${w}" y="${h + 13}" text-anchor="end">${esc(days.at(-1) ?? "")}</text>
<text x="${w}" y="11" text-anchor="end">${num(max)} on the busiest day, summed over updates</text></svg>
</figure>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfbfa;--fg:#1d1d1f;--muted:#6e6e73;--line:#e3e3e0;--card:#fff;
--c1:#2f6fde;--c2:#1f9e78;--c3:#d9822b;--c4:#9a59c9;--c5:#c9476a;--other:#b8b8bd;
--live:#1f9e78;--rolling:#2f6fde;--back:#c9476a;--rev:#d9822b}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--fg:#ececee;--muted:#98989f;--line:#2a2a2e;--card:#18181b;--other:#55555c}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:1100px;padding:24px 16px 64px;background:var(--bg);color:var(--fg);
font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
p,.mono{overflow-wrap:anywhere}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:0 0 2px}
header{margin-bottom:16px}.muted{color:var(--muted)}.mono{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
.notice{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:8px 0}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:16px 0;overflow-x:auto}
figure{margin:12px 0}figure svg{width:100%;height:auto}figure text{fill:var(--muted);font-size:11px}
table{width:100%;border-collapse:collapse;min-width:640px}
th{text-align:left;font-weight:600;color:var(--muted);font-size:12px;border-bottom:1px solid var(--line);padding:6px 8px}
td{border-bottom:1px solid var(--line);padding:8px;vertical-align:top}tr:last-child td{border-bottom:0}
.num{text-align:right;white-space:nowrap}.nowrap{white-space:nowrap}.msg{white-space:pre-wrap}
td:first-child{white-space:nowrap}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.badge{font-size:12px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.badge.live{color:var(--live)}.badge.rolling-out{color:var(--rolling)}.badge.rolled-back{color:var(--back)}
.badge.reverted{color:var(--rev)}.badge.replaced{color:var(--muted)}
.spark{display:block;margin-left:auto;margin-top:4px}.spark polyline{fill:none;stroke:var(--c1);stroke-width:1.5}
`;
