import type { BaseRecord, JsonObject } from "@tide-ota/protocol";
import {
  MAX_BASE_BYTES,
  MAX_REPLY_BYTES,
  ProtocolError,
  assetHash,
  baseKey,
  contentKey,
  decodeBaseRecord,
  replyKey,
} from "@tide-ota/protocol";

import type { Bucket } from "./bucket.ts";
import { isKey } from "./bucket.ts";
import { isObject, sameBytes } from "./keys.ts";
import { isTime } from "./status.ts";

/** A command's refusal or failure. Its message names keys, variables and rules, never stored data. */
export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
}

export type Platform = "ios" | "android";

/** Returns the `--platform` values, both by default; a repeat is refused. */
export function platformsOf(values: readonly string[] | undefined): Platform[] {
  const platforms: Platform[] = [];
  for (const p of (values ?? ["ios", "android"]).map((v) => platformOf(v))) {
    // Two writes over one read ETag would fail the run against its own pointer.
    if (platforms.includes(p)) throw new PublishError(`--platform ${p} is given twice`);
    platforms.push(p);
  }
  return platforms;
}

/** Returns `value` as a platform, or refuses it as `name`. */
export function platformOf(value: string, name = "--platform"): Platform {
  if (value !== "ios" && value !== "android")
    throw new PublishError(`${name} must be ios or android`);
  return value;
}

/** What `updates/<updateId>.json` holds: enough to rebuild the update's manifest byte for byte, URLs included. */
export interface ReleaseRecord {
  readonly updateId: string;
  readonly channel: string;
  readonly runtimeVersion: string;
  readonly platform: Platform;
  readonly createdAt: string;
  readonly serverUrl: string;
  readonly assetUrl: string;
  readonly launchAsset: { readonly hash: string };
  readonly assets: readonly RecordedAsset[];
  readonly extra: JsonObject;
}

interface RecordedAsset {
  readonly key: string;
  readonly hash: string;
  readonly fileExtension: string;
}

export const RECORD_PREFIX = "updates/";
export const BASE_PREFIX = "bases/";
const VERSION = 1;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const FILE_EXTENSION = /^\.[A-Za-z0-9]{1,16}$/;
const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|\[::1\])$/;
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const recordKey = (updateId: string) => `${RECORD_PREFIX}${updateId}.json`;

/** The launch asset URL shape, permanent once published. */
export const launchUrl = (serverUrl: string, hash: string) =>
  `${serverUrl}/bundles/${contentKey(hash)}`;

/** The asset URL shape, permanent once published. */
export const assetUrl = (assetBase: string, hash: string) =>
  `${assetBase}/assets/${contentKey(hash)}`;

/**
 * Returns `value` as a URL base without a trailing `/`, or undefined unless it is an absolute `https:` URL (or
 * `http:` to a loopback IP literal) with no credentials, query or fragment.
 */
export function urlBase(value: string): string | undefined {
  const url = URL.parse(value);
  if (
    url === null ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.test(url.hostname))) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return undefined;
  }
  return url.href.replace(/\/$/, "");
}

/** Returns what is wrong with a target, under the name of its flag, or undefined. */
export function targetProblem(
  channel: string,
  runtime: string,
  platform: string,
): string | undefined {
  try {
    replyKey(channel, runtime, platform);
    return undefined;
  } catch (e) {
    if (!(e instanceof ProtocolError)) throw e;
    const flag = e.field === "runtimeVersion" ? "runtime-version" : e.field;
    return `--${flag} ${e.message.slice(e.field.length + 1)}`;
  }
}

/** Returns the record bytes: one JSON object, keys in a fixed order, no trailing newline, at most 2 MiB. */
export function encodeRecord(record: ReleaseRecord): Uint8Array<ArrayBuffer> {
  const r = record;
  const fail = (field: string, rule: string) => new ProtocolError(`record.${field}`, rule);
  if (typeof r.updateId !== "string" || !isKey(recordKey(r.updateId))) {
    throw fail("updateId", "must be a lowercase UUID");
  }
  // Checked first: replyKey coerces its arguments, and an object without a usable toString throws a TypeError.
  for (const field of ["channel", "runtimeVersion", "platform"] as const) {
    if (typeof r[field] !== "string") throw fail(field, "must be a string");
  }
  replyKey(r.channel, r.runtimeVersion, r.platform);
  if (!isTime(r.createdAt))
    throw fail("createdAt", "must be an ISO 8601 UTC time with milliseconds");
  for (const field of ["serverUrl", "assetUrl"] as const) {
    if (typeof r[field] !== "string" || urlBase(r[field]) !== r[field]) {
      throw fail(field, "must be an https URL base without a trailing /");
    }
  }
  if (!isObject(r.launchAsset)) throw fail("launchAsset", "must be an object");
  const launchAsset = { hash: assetHash(r.launchAsset.hash, "record.launchAsset.hash") };
  if (!Array.isArray(r.assets)) throw fail("assets", "must be an array");
  const assets = r.assets.map((a: unknown, i) => {
    if (!isObject(a)) throw fail(`assets[${i}]`, "must be an object");
    if (typeof a.key !== "string" || !KEY.test(a.key)) {
      throw fail(`assets[${i}].key`, "must be 1 to 64 of A-Z, a-z, 0-9, _ and -");
    }
    if (typeof a.fileExtension !== "string" || !FILE_EXTENSION.test(a.fileExtension)) {
      throw fail(`assets[${i}].fileExtension`, "must be a dot and 1 to 16 of A-Z, a-z and 0-9");
    }
    return {
      key: a.key,
      hash: assetHash(a.hash, `record.assets[${i}].hash`),
      fileExtension: a.fileExtension,
    };
  });
  if (!isObject(r.extra)) throw fail("extra", "must be an object");
  const bytes = new Uint8Array(
    encoder.encode(
      JSON.stringify({
        version: VERSION,
        updateId: r.updateId,
        channel: r.channel,
        runtimeVersion: r.runtimeVersion,
        platform: r.platform,
        createdAt: r.createdAt,
        serverUrl: r.serverUrl,
        assetUrl: r.assetUrl,
        launchAsset,
        assets,
        extra: r.extra,
      }),
    ),
  );
  if (bytes.length > MAX_REPLY_BYTES) throw fail("", `is over ${MAX_REPLY_BYTES} bytes`);
  return bytes;
}

/** Returns the record `bytes` hold; anything `encodeRecord` would not have written is refused. */
export function decodeRecord(bytes: Uint8Array): ReleaseRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(bytes));
  } catch {
    throw new ProtocolError("record", "is not UTF-8 JSON");
  }
  if (!isObject(parsed)) throw new ProtocolError("record", "must be a JSON object");
  if (parsed.version !== VERSION) throw new ProtocolError("record.version", "is not supported");
  const record = parsed as unknown as ReleaseRecord;
  const canonical = encodeRecord(record);
  if (!sameBytes(canonical, bytes)) {
    throw new ProtocolError("record", "is not in the form tide writes");
  }
  return record;
}

/** Returns the release record at `key`, undefined when absent; one that does not decode or names another ID refuses. */
export async function readReleaseRecord(
  bucket: Pick<Bucket, "get">,
  key: string,
): Promise<ReleaseRecord | undefined> {
  const object = await bucket.get(key, MAX_REPLY_BYTES);
  if (object === undefined) return undefined;
  let record;
  try {
    record = decodeRecord(object.bytes);
  } catch (e) {
    if (!(e instanceof ProtocolError)) throw e;
    throw new PublishError(`${key} is unreadable: ${e.message}`);
  }
  if (recordKey(record.updateId) !== key) {
    throw new PublishError(`${key} is unreadable: its updateId differs from its name`);
  }
  return record;
}

/** Returns the base record at `key`, undefined when absent; one that does not decode or names another ID refuses. */
export async function readBaseRecord(
  bucket: Pick<Bucket, "get">,
  key: string,
): Promise<BaseRecord | undefined> {
  const object = await bucket.get(key, MAX_BASE_BYTES);
  if (object === undefined) return undefined;
  let record;
  try {
    record = decodeBaseRecord(object.bytes);
  } catch (e) {
    if (!(e instanceof ProtocolError)) throw e;
    throw new PublishError(`${key} is unreadable: ${e.message}`);
  }
  if (baseKey(record.updateId) !== key) {
    throw new PublishError(`${key} is unreadable: its updateId differs from its name`);
  }
  return record;
}

/** `--message` and `--commit`, each null when not given. */
export interface NoteText {
  readonly message: string | null;
  readonly commit: string | null;
}

export const NOTE_USAGE = "[--message <text>] [--commit <sha>]";
const MAX_MESSAGE = 1024;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const noteKey = (id: string) => `notes/${id}.json`;

/** Returns `--message` and `--commit`, refusing a message with a control character or a commit not a full SHA. */
export function noteText(values: {
  message?: string | undefined;
  commit?: string | undefined;
}): NoteText {
  const { message = null, commit = null } = values;
  if (message !== null && !messageOk(message)) {
    throw new PublishError(
      `--message must be 1 to ${MAX_MESSAGE} characters without control characters but tab and newline`,
    );
  }
  if (commit !== null && !COMMIT.test(commit)) {
    throw new PublishError("--commit must be a full lowercase hex commit SHA");
  }
  return { message, commit };
}

/** True for 1 to 1,024 code points with no control character but tab and newline, which could rewrite a terminal. */
function messageOk(m: string): boolean {
  if (m === "") return false;
  let length = 0;
  for (const c of m) {
    const n = c.codePointAt(0) ?? 0;
    if ((n < 0x20 && n !== 0x09 && n !== 0x0a) || (n >= 0x7f && n <= 0x9f)) return false;
    if (++length > MAX_MESSAGE) return false;
  }
  return true;
}

/**
 * Returns the bytes of a note. A rollback to the embedded update has no update ID, so its note also names the
 * pointer it wrote and its commitTime.
 */
export function encodeNote(
  text: NoteText,
  rollback?: { readonly pointer: string; readonly commitTime: string },
): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(JSON.stringify({ version: VERSION, ...text, ...rollback })));
}
