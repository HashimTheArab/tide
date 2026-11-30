import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import {
  buildRollBackToEmbedded,
  contentKey,
  encodeStoredReply,
  replyKey,
} from "@tide-ota/protocol";

import type { Env, Writer } from "./keys.ts";
import type { Note, NoteText } from "./publish-record.ts";
import type { Plan, PublishOptions } from "./publish.ts";
import { isKey } from "./bucket.ts";
import { openWriter } from "./keys.ts";
import { createdAtFloor } from "./pointer.ts";
import {
  NOTE_USAGE,
  PublishError,
  encodeNote,
  noteKey,
  noteText,
  platformOf,
  platformsOf,
  recordKey,
} from "./publish-record.ts";
import {
  commit,
  compose,
  execute,
  parsed,
  plan,
  readTargets,
  recordedKeys,
  storedContent,
  writeStep,
} from "./publish.ts";

export const ROLLBACK_USAGE = `usage: tide rollback --embedded --channel <name> --runtime-version <version> [--platform ios|android]... ${NOTE_USAGE}
       tide rollback --to <updateId> [--to <updateId>]... ${NOTE_USAGE}`;
export const REPUBLISH_USAGE = `usage: tide republish <updateId>... [--channel <name>] [--runtime-version <version>] ${NOTE_USAGE}`;

/** What a write command does once its arguments are parsed, given the opened writer. */
type Prepare = (writer: Writer, now: () => number) => Promise<Plan>;

/**
 * Rolls pointers back: `--embedded` serves a signed `rollBackToEmbedded`, `--to` republishes each update onto its own
 * pointer. Exit codes as publish: 0 every pointer written, 2 refused before any write, 1 failed after writes began.
 */
export async function rollback(
  args: readonly string[],
  env: Env,
  options: PublishOptions,
): Promise<0 | 1 | 2> {
  return await run(env, options, () => {
    const { values } = parsed(ROLLBACK_USAGE, () =>
      parseArgs({
        args: [...args],
        options: {
          embedded: { type: "boolean" },
          to: { type: "string", multiple: true },
          channel: { type: "string" },
          "runtime-version": { type: "string" },
          platform: { type: "string", multiple: true },
          json: { type: "boolean" },
          message: { type: "string" },
          commit: { type: "string" },
        },
        strict: true,
        allowPositionals: false,
      }),
    );
    const { embedded, to, channel, platform, json = false } = values;
    const runtime = values["runtime-version"];
    const text = noteText(values);
    if (embedded === true && to !== undefined) {
      throw new PublishError(`give --embedded or --to, not both; ${ROLLBACK_USAGE}`);
    }
    if (to !== undefined) {
      if (channel !== undefined || runtime !== undefined || platform !== undefined) {
        throw new PublishError(
          "--to rolls each update back on its own pointer: it takes no --channel, --runtime-version or --platform",
        );
      }
      return { json, prepare: republishing(updateIds(to), { kind: "rollback", ...text }) };
    }
    if (embedded !== true) throw new PublishError(`give --embedded or --to; ${ROLLBACK_USAGE}`);
    if (channel === undefined || runtime === undefined) {
      throw new PublishError(`--embedded needs --channel and --runtime-version; ${ROLLBACK_USAGE}`);
    }
    const keys = platformsOf(platform).map((p) => replyKey(channel, runtime, p));
    return { json, prepare: rollingBack(keys, text) };
  });
}

/**
 * Republishes each stored update under a new ID with a fresh `createdAt`, onto `--channel` or its own channel. Exit
 * codes as publish.
 */
export async function republish(
  args: readonly string[],
  env: Env,
  options: PublishOptions,
): Promise<0 | 1 | 2> {
  return await run(env, options, () => {
    const { values, positionals } = parsed(REPUBLISH_USAGE, () =>
      parseArgs({
        args: [...args],
        options: {
          channel: { type: "string" },
          "runtime-version": { type: "string" },
          json: { type: "boolean" },
          message: { type: "string" },
          commit: { type: "string" },
        },
        strict: true,
        allowPositionals: true,
      }),
    );
    if (positionals.length === 0) {
      throw new PublishError(`give at least one update ID; ${REPUBLISH_USAGE}`);
    }
    const { channel, json = false } = values;
    const runtime = values["runtime-version"];
    // Refuses a bad channel or runtime before the writer opens.
    if (channel !== undefined) replyKey(channel, "1", "ios");
    if (runtime !== undefined) replyKey("main", runtime, "ios");
    const note = { kind: "republish", ...noteText(values) } as const;
    return { json, prepare: republishing(updateIds(positionals), note, channel, runtime) };
  });
}

/** Parses, opens the writer for the shipped builds' identity, prepares, then commits. */
async function run(
  env: Env,
  options: PublishOptions,
  parse: () => { readonly json: boolean; readonly prepare: Prepare },
): Promise<0 | 1 | 2> {
  const { out, now = Date.now } = options;
  return await execute(options, async () => {
    const { json, prepare } = parse();
    const writer = await openWriter(env, { now });
    const ready = await prepare(writer, now);
    return writeStep(json, out, (done) => commit(ready, done));
  });
}

/** Returns the IDs, each a lowercase UUID, given once. */
function updateIds(ids: readonly string[]): readonly string[] {
  for (const [i, id] of ids.entries()) {
    if (!isKey(recordKey(id))) throw new PublishError("an update ID is not a lowercase UUID");
    if (ids.indexOf(id) !== i) throw new PublishError(`update ID ${id} is given twice`);
  }
  return ids;
}

/** Signs a `rollBackToEmbedded` for each existing pointer, committed after the time it replaces. */
function rollingBack(keys: readonly string[], text: NoteText): Prepare {
  return async (writer, now) => {
    const { targets, local, checkCertificate } = await readTargets(
      writer,
      keys.map((key) => ({ key })),
      now,
    );
    const records = [];
    const pointers = [];
    for (const { key, previous } of targets) {
      // A typo in the channel or runtime must not "succeed" while the bad update keeps serving.
      if (previous.etag === undefined) {
        throw new PublishError(`${key} does not exist: there is nothing to roll back`);
      }
      const commitTime = new Date(createdAtFloor(local, previous));
      const multipart = await writer.signedReply(
        "directive",
        buildRollBackToEmbedded({ commitTime }),
      );
      const time = commitTime.toISOString();
      const [, channel = "", runtimeVersion = "", platform] = key.split("/");
      const note = {
        kind: "rollback",
        channel,
        runtimeVersion,
        platform: platformOf(platform ?? ""),
        time,
      } as const;
      // No update ID names it, so the note is filed under a fresh one.
      records.push([
        noteKey(randomUUID()),
        encodeNote({ ...note, updateId: null, source: null, ...text }),
      ] as const);
      pointers.push({
        key,
        previous,
        reply: encodeStoredReply({ kind: "rollBackToEmbedded", ...multipart }),
        report: { updateId: null, time },
      });
    }
    return await plan(writer, checkCertificate, records, pointers);
  };
}

/**
 * Republishes each update's stored record under a new ID onto `channel`, or its own. Its bundle and assets must be
 * stored already; nothing is uploaded.
 */
function republishing(
  ids: readonly string[],
  note: Pick<Note, "kind"> & NoteText,
  channel?: string,
  runtime?: string,
): Prepare {
  return async (writer, now) => {
    const { bucket } = writer;
    // Every retained record decodes and agrees on asset keys, the source's included, as a publish requires.
    const { records: retained } = await recordedKeys(bucket, { wanted: ids.map(recordKey) });
    const stored = await storedContent(bucket);
    const sources = [];
    for (const id of ids) {
      const record = retained.get(recordKey(id));
      if (record === undefined) throw new PublishError(`no release record for update ${id}`);
      if (runtime !== undefined && record.runtimeVersion !== runtime) {
        throw new PublishError(
          `update ${id} was built for another runtime version than --runtime-version`,
        );
      }
      const target = channel ?? record.channel;
      const key = replyKey(target, record.runtimeVersion, record.platform);
      const twin = sources.find((s) => s.key === key);
      // Two writes over one read ETag would fail the run against its own pointer.
      if (twin !== undefined) {
        throw new PublishError(`updates ${twin.record.updateId} and ${id} both target ${key}`);
      }
      const referenced = [
        `bundles/${contentKey(record.launchAsset.hash)}`,
        ...record.assets.map((a) => `assets/${contentKey(a.hash)}`),
      ];
      const missing = referenced.find((k) => !stored.has(k));
      if (missing !== undefined) {
        throw new PublishError(`update ${id} references ${missing}, which is missing`);
      }
      sources.push({ key, record, channel: target });
    }

    const { targets, local, checkCertificate } = await readTargets(writer, sources, now);
    const records = [];
    const pointers = [];
    for (const { key, record, channel: target, previous } of targets) {
      // Newer than the code it copies too, even when that was stamped by a clock ahead of this one.
      const createdAt = Math.max(createdAtFloor(local, previous), Date.parse(record.createdAt) + 1);
      const { updateId: _, createdAt: __, ...draft } = record;
      const c = await compose(
        writer,
        { ...draft, channel: target },
        createdAt,
        { key, previous },
        {
          ...note,
          source: record.updateId,
        },
      );
      records.push(...c.records);
      pointers.push(c.pointer);
    }
    return await plan(writer, checkCertificate, records, pointers);
  };
}
