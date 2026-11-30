import type { StoredReply } from "@tide-ota/protocol";
import { UUID } from "@tide-ota/protocol";

/** Stock clients list at most this many recently failed updates. */
const MAX_FAILED_IDS = 5;
const QUOTED_UUID = new RegExp(`^"(${UUID.source.slice(1, -1)})"$`, "i");
const encoder = new TextEncoder();

/**
 * One Workers Analytics Engine data point; the layouts are in `docs/design.md`, Observability. Every value is bounded,
 * so a point stays far inside Analytics Engine's limits whatever the client sends.
 */
export interface DataPoint {
  indexes: [string];
  blobs: string[];
  doubles: number[];
}

/** The rollout side a request was assigned; `none` when the pointer holds no rollout or the reply is a 503. */
export type RolloutSide = "new" | "earlier" | "none";

/** Receives each point as it is recorded; it is never awaited. */
export type AnalyticsSink = (point: DataPoint) => void;

/** `channel` and `runtime` must already match the reply key grammar; every other value is read raw from `header`. */
export function manifestPoint(
  reply: StoredReply["kind"] | "503",
  side: RolloutSide,
  platform: "ios" | "android",
  channel: string,
  runtime: string,
  header: (name: string) => string | undefined,
): DataPoint {
  return {
    indexes: [channel],
    blobs: [
      reply,
      platform,
      runtime,
      updateId(header("expo-current-update-id")),
      updateId(header("expo-embedded-update-id")),
      failedUpdateIds(header("expo-recent-failed-update-ids")),
      side,
    ],
    // Only presence: the value is the client's error message, which may hold user data.
    doubles: [header("expo-fatal-error") === undefined ? 0 : 1],
  };
}

/** Returns `value` lowercased when it is a UUID, else empty. */
function updateId(value: string | undefined): string {
  const id = value?.toLowerCase() ?? "";
  return UUID.test(id) ? id : "";
}

/**
 * Returns the UUIDs of an RFC 8941 list of strings, lowercased, comma-joined, in order and at most 5; every other
 * member is dropped.
 */
function failedUpdateIds(value: string | undefined): string {
  const ids: string[] = [];
  for (const member of value?.split(",") ?? []) {
    const id = QUOTED_UUID.exec(member.trim())?.[1];
    if (id !== undefined) ids.push(id.toLowerCase());
    if (ids.length === MAX_FAILED_IDS) break;
  }
  return ids.join(",");
}

/** The shortest `TIDE_DEVICE_KEY`: 32 characters, as 24 random bytes in base64 are. */
const MIN_DEVICE_KEY = 32;

/**
 * Returns a function giving a lowercase client ID's install token for today (UTC): 16 hex digits of
 * HMAC-SHA256(HMAC-SHA256(`secret`, date), client ID). Without `secret` no one can link a token to a client ID, and
 * tokens of one install on two days are unrelated.
 */
export function installTokens(secret: string): (clientId: string) => Promise<string> {
  if (secret.length < MIN_DEVICE_KEY) {
    throw new Error(`TIDE_DEVICE_KEY must be at least ${MIN_DEVICE_KEY} characters`);
  }
  const hmac = (key: CryptoKey, data: string) =>
    crypto.subtle.sign("HMAC", key, encoder.encode(data));
  const importKey = (raw: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
    crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const root = importKey(new Uint8Array(encoder.encode(secret)));
  let day: { readonly date: string; readonly key: Promise<CryptoKey> } | undefined;
  return async (clientId) => {
    const date = new Date().toISOString().slice(0, 10);
    if (day?.date !== date)
      day = { date, key: root.then(async (k) => importKey(await hmac(k, date))) };
    const mac = new Uint8Array(await hmac(await day.key, clientId), 0, 8);
    return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  };
}

/** The devices dataset's point for a `/manifest` check: its `point`, under `token`, with the channel last. */
export function deviceCheckPoint(token: string, point: DataPoint): DataPoint {
  return { indexes: [token], blobs: [...point.blobs, point.indexes[0]], doubles: point.doubles };
}

/** The devices dataset's point for a `/bundles` GET answered with the full bundle or a patch. */
export function bundlePoint(
  token: string,
  hex: string,
  patch: boolean,
  sent: number,
  bundleSize: number,
): DataPoint {
  return {
    indexes: [token],
    blobs: ["bundle", hex, patch ? "patch" : "full"],
    doubles: [sent, bundleSize],
  };
}
