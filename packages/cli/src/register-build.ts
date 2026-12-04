import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import type { BaseAsset } from "@tide-ota/protocol";
import {
  MAX_BASE_BYTES,
  ProtocolError,
  assetContentType,
  baseKey,
  contentKey,
  encodeBaseRecord,
  replyKey,
  sha256Base64Url,
} from "@tide-ota/protocol";

import type { Bucket } from "./bucket.ts";
import type { Env } from "./keys.ts";
import type { PublishOptions, WriteStep } from "./publish.ts";
import { buildIdentity, member, servingBucket } from "./keys.ts";
import { ownRuntimes, writing } from "./pointer.ts";
import { readRegular } from "./publish-export.ts";
import { PublishError, platformOf } from "./publish-record.ts";
import { addKey, execute, once, parsed, recordedKeys, requiredOnce } from "./publish.ts";
import { bucketFromEnv } from "./storage.ts";

export const REGISTER_BUILD_USAGE =
  "usage: tide register-build --platform ios|android --runtime-version <version> --manifest <app.manifest> --bundle <file> [--assets-dir <dir>]";
const MANIFEST_LIMIT = 16 * 1024 * 1024;
const MD5 = /^[0-9a-f]{32}$/;
const RERUN = "run register-build again before any other writer";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Records a store build's embedded bundle as `bases/<id>`, its assets joining the asset key identity check. Exit codes
 * as publish: 0 registered (or already), 2 refused before any write, 1 failed after a write was attempted.
 */
export async function registerBuild(
  args: readonly string[],
  env: Env,
  options: PublishOptions,
): Promise<0 | 1 | 2> {
  return await execute(options, () => prepare(args, env, options));
}

async function prepare(
  args: readonly string[],
  env: Env,
  { out, now = Date.now, cwd = process.cwd() }: PublishOptions,
): Promise<WriteStep> {
  const given = parse(args);
  replyKey("main", given.runtime, given.platform); // Refuses a bad runtime.
  // The bucket must serve the shipped builds' identity, so a build is never registered in another environment's.
  const identity = await buildIdentity(env, now());
  const bucket = bucketFromEnv(env);

  const { id, key, assets: listed } = readManifest(resolve(cwd, given.manifest));
  const bundle = readRegular(resolve(cwd, given.bundle), Infinity, "--bundle");
  const launch = await sha256Base64Url(bundle);
  const assets = await embeddedAssets(
    listed,
    given.assetsDir === undefined ? undefined : resolve(cwd, given.assetsDir),
  );
  const record = encodeBaseRecord({
    kind: "embedded",
    updateId: id,
    runtimeVersion: given.runtime,
    platform: given.platform,
    launchAsset: { hash: launch },
    assets,
  });

  // An empty bucket serves no identity, so its first publish could pin another under this build's asset keys.
  await servingBucket(
    bucket,
    identity,
    "reply/no-update is absent: publish before register-build, so the bucket serves the builds' identity",
  );
  // So a build reusing another identity's runtime is refused before it ships.
  await ownRuntimes(bucket, identity.keyId, new Set([`${given.runtime}/${given.platform}`]));
  const stored = await bucket.get(key, MAX_BASE_BYTES);
  if (stored !== undefined && !Buffer.from(record).equals(stored.bytes)) {
    throw new PublishError(`${key} holds another build`);
  }
  const { keys: recorded } = await recordedKeys(bucket);
  for (const a of assets) addKey(recorded, a.key, a.hash, "this build");
  const bundleKey = `bundles/${contentKey(launch)}`;

  return async () => {
    // The bundle is written first, so a stored identical base proves it is there; a lost create stored the same bytes.
    if (stored === undefined) {
      await writing(
        bundleKey,
        () => bucket.putIfAbsent(bundleKey, bundle, assetContentType("bundle")),
        RERUN,
      );
      await createBase(bucket, key, record);
    }
    out(`${key} ${bundleKey}`);
  };
}

/** Creates `key`; a lost create succeeds only when the stored bytes are `record`. */
async function createBase(bucket: Bucket, key: string, record: Uint8Array<ArrayBuffer>) {
  if ((await writing(key, () => bucket.putIfAbsent(key, record), RERUN)) !== undefined) return;
  const stored = await writing(key, () => bucket.get(key, MAX_BASE_BYTES), RERUN);
  if (stored === undefined || !Buffer.from(record).equals(stored.bytes)) {
    throw new PublishError(`${key} holds another build`);
  }
}

function parse(args: readonly string[]) {
  const { values } = parsed(REGISTER_BUILD_USAGE, () =>
    parseArgs({
      args: [...args],
      options: {
        platform: { type: "string", multiple: true },
        "runtime-version": { type: "string", multiple: true },
        manifest: { type: "string", multiple: true },
        bundle: { type: "string", multiple: true },
        "assets-dir": { type: "string", multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }),
  );
  const required = (name: keyof typeof values) => requiredOnce(values, name, REGISTER_BUILD_USAGE);
  return {
    platform: platformOf(required("platform")),
    runtime: required("runtime-version"),
    manifest: required("manifest"),
    bundle: required("bundle"),
    assetsDir: once(values, "assets-dir"),
  };
}

interface ListedAsset {
  readonly key: string;
  readonly file: string | undefined; // Where an iOS build copies it, case-folded as the build disk compares names.
}

/** Returns the embedded update ID, its base record key and each asset from a build's `app.manifest`. */
function readManifest(path: string): { id: string; key: string; assets: ListedAsset[] } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(utf8.decode(readRegular(path, MANIFEST_LIMIT, "--manifest")));
  } catch (e) {
    if (e instanceof PublishError) throw e;
    throw new PublishError("--manifest is not UTF-8 JSON");
  }
  const id = member(manifest, "id") as string;
  let key;
  try {
    key = baseKey(id);
  } catch (e) {
    if (!(e instanceof ProtocolError)) throw e;
    throw new PublishError("the manifest's id is not a lowercase UUID");
  }
  const assets = member(manifest, "assets");
  if (!Array.isArray(assets)) throw new PublishError("the manifest's assets is not an array");
  const listed = (assets as unknown[]).map((a, i) => {
    const key = member(a, "packagerHash");
    if (typeof key !== "string" || !MD5.test(key)) {
      throw new PublishError(`the manifest's assets[${i}].packagerHash is not 32 lowercase hex`);
    }
    const dir = member(a, "nsBundleDir") ?? "";
    const name = member(a, "nsBundleFilename");
    const type = member(a, "type");
    const ios = typeof dir === "string" && typeof name === "string" && typeof type === "string";
    return { key, file: ios ? `${dir}/${name}.${type}`.toLowerCase() : undefined };
  });
  return { id, key, assets: listed };
}

/**
 * Returns each key with the SHA-256 of the file under `dir` whose MD5 it is. Files are found by content, never by
 * location, since a packaged copy may be re-encoded; symlinks and special files are skipped. A key is left out when
 * another key the iOS build copies to the same file has one: that copy overwrote its file, so the build holds none.
 */
async function embeddedAssets(
  listed: readonly ListedAsset[],
  dir: string | undefined,
): Promise<BaseAsset[]> {
  if (listed.length === 0) return [];
  if (dir === undefined) throw new PublishError("the manifest lists assets: give --assets-dir");
  const byMd5 = new Map<string, string>();
  const walk = async (rel: string) => {
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      throw new PublishError(`--assets-dir ${JSON.stringify(rel || ".")} cannot be listed`);
    }
    for (const e of entries) {
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(path);
      if (!e.isFile()) continue;
      const bytes = readRegular(join(dir, path), Infinity, `--assets-dir ${JSON.stringify(path)}`);
      const md5 = createHash("md5").update(bytes).digest("hex");
      const hash = await sha256Base64Url(bytes);
      const seen = byMd5.get(md5);
      // MD5 collides; SHA-256 is the identity the key check compares.
      if (seen !== undefined && seen !== hash) {
        throw new PublishError(`--assets-dir holds two different files with MD5 ${md5}`);
      }
      byMd5.set(md5, hash);
    }
  };
  await walk("");
  const copied = new Set(listed.filter((a) => byMd5.has(a.key)).map((a) => a.file));
  return listed.flatMap(({ key, file }) => {
    const hash = byMd5.get(key);
    if (hash !== undefined) return [{ key, hash }];
    if (file !== undefined && copied.has(file)) return [];
    throw new PublishError(`no file in --assets-dir has the MD5 ${key}`);
  });
}
