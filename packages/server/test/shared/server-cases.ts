import { beforeEach, describe, expect, test } from "vitest";

import type { Identities, NoUpdateReply, Rollout, StoredReply } from "@tide-ota/protocol";
import {
  MAX_BASE_BYTES,
  MAX_IDENTITIES_BYTES,
  MAX_KEYID_BYTES,
  MAX_REPLY_BYTES,
  NO_UPDATE_KEY,
  applyBsdiff,
  baseKey,
  certificatePublicKey,
  contentKey,
  decodeBaseRecord,
  decodeNoUpdate,
  decodePointer,
  decodeStoredReply,
  encodeBaseRecord,
  encodeIdentityNoUpdate,
  encodeRollout,
  encodeStoredReply,
  parseMultipart,
  patchKey,
  replyKey,
  sha256Base64Url,
  verifyExpoSignature,
} from "@tide-ota/protocol";

import { CLIENT_HIGH, CLIENT_LOW, fixture } from "./fixtures.ts";

/** One runtime's real entry, configured with app ID `tide-test`, and its native way to seed the bucket. */
export interface Harness {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Sends a GET with exactly `headers`, adding none of the client's defaults such as `accept`. */
  request(path: string, headers: Readonly<Record<string, string>>): Promise<Response>;
  /** Stores `bytes` at a logical key, replacing whatever is there. */
  put(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Stores `bytes` at a literal native location that no valid key may map to. */
  putRaw(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  remove(key: string): Promise<void>;
  /** Seeds an object at `key` that this runtime's store adapter must reject rather than serve or call absent. */
  putFault(key: string): Promise<void>;
}

const IMMUTABLE = "public, max-age=31536000, immutable";
const BUNDLE_VARY = "A-IM, Expo-Current-Update-ID, Expo-Requested-Update-ID";
const EMPTY_HASH = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

/** Returns every byte value followed by `label`, so each case stores distinct bytes under its own hash. */
async function asset(label: string) {
  const bytes = new Uint8Array([
    ...Array.from({ length: 256 }, (_, i) => i),
    ...new TextEncoder().encode(label),
  ]);
  const hash = await sha256Base64Url(bytes);
  return { bytes, hash, key: `assets/${contentKey(hash)}` };
}

/** Registers the server behaviour tests every runtime must pass. */
export function serverCases(harness: Harness): void {
  const get = async (path: string, init?: RequestInit) => {
    const res = await harness.fetch(path, init);
    return { res, body: new Uint8Array(await res.arrayBuffer()) };
  };

  test("/hc answers ok", async () => {
    const { res, body } = await get("/hc");
    expect(res.status).toBe(200);
    expect(new TextDecoder().decode(body)).toBe("ok");
  });

  test("/assets streams the stored bytes with an immutable cache and their length", async () => {
    const a = await asset("bytes");
    await harness.put(a.key, a.bytes);
    const { res, body } = await get(`/assets?h=${a.hash}`);
    expect(res.status).toBe(200);
    expect(body).toEqual(a.bytes);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(res.headers.get("content-length")).toBe(String(a.bytes.length));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  test.each([
    ["png", "image/png"],
    ["PNG", "image/png"],
    ["heic", "image/heic"], // An Expo default outside Metro's list.
    ["bundle", "application/javascript"],
    ["zzz", "application/octet-stream"],
    ["", "application/octet-stream"],
  ])("ext=%s is served as %s", async (ext, type) => {
    const a = await asset(`ext ${ext}`);
    await harness.put(a.key, a.bytes);
    const { res, body } = await get(`/assets?h=${a.hash}&ext=${ext}&platform=ios`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(body).toEqual(a.bytes);
  });

  test("a repeated ext is served as application/octet-stream", async () => {
    const a = await asset("two exts");
    await harness.put(a.key, a.bytes);
    const { res } = await get(`/assets?h=${a.hash}&ext=png&ext=jpg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  test("HEAD /assets answers the same headers with no body", async () => {
    const a = await asset("head");
    await harness.put(a.key, a.bytes);
    const { res, body } = await get(`/assets?h=${a.hash}&ext=png`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(body.length).toBe(0);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(res.headers.get("content-length")).toBe(String(a.bytes.length));
  });

  test.each([
    ["no h", ""],
    ["an empty h", "h="],
    ["42 characters", `h=${EMPTY_HASH.slice(0, 42)}`],
    ["44 characters", `h=${EMPTY_HASH}A`],
    ["= padding", `h=${encodeURIComponent(`${EMPTY_HASH}=`)}`],
    ["a +", `h=${encodeURIComponent(`+${EMPTY_HASH.slice(1)}`)}`],
    ["a /", `h=${encodeURIComponent(`/${EMPTY_HASH.slice(1)}`)}`],
    ["non-zero trailing bits", `h=${EMPTY_HASH.slice(0, 42)}V`],
    ["64 hex characters", `h=${"e3b0c442".repeat(8)}`],
    ["a repeated h", `h=${EMPTY_HASH}&h=${EMPTY_HASH}`],
    ["only the legacy asset parameter", "asset=foo.png"],
  ])("/assets with %s is 400 and not cached", async (_, query) => {
    const { res } = await get(`/assets?${query}`);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("/assets for a well-formed hash with no object is 404 and not cached", async () => {
    const a = await asset("absent");
    const { res } = await get(`/assets?h=${a.hash}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("/bundles/<hex> streams the stored launch bundle as immutable JavaScript", async () => {
    const a = await asset("bundle");
    const key = a.key.replace("assets/", "bundles/");
    await harness.put(key, a.bytes);
    for (const method of ["GET", "HEAD"]) {
      const { res, body } = await get(`/${key}`, { method });
      expect(res.status).toBe(200);
      expect(body).toEqual(method === "GET" ? a.bytes : new Uint8Array());
      expect(res.headers.get("content-type")).toBe("application/javascript");
      expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
      // A shared cache must not answer a later patch request with this full bundle.
      expect(res.headers.get("vary")).toBe(BUNDLE_VARY);
      expect(res.headers.get("content-length")).toBe(String(a.bytes.length));
    }
  });

  test("/bundles never serves an asset, an absent bundle or a malformed hex", async () => {
    const a = await asset("not a bundle");
    await harness.put(a.key, a.bytes);
    const hex = contentKey(a.hash);
    for (const [path, status] of [
      [`/bundles/${hex}`, 404],
      [`/bundles/${hex.toUpperCase()}`, 400],
      [`/bundles/${hex.slice(1)}`, 400],
      [`/bundles/${a.hash}`, 400],
    ] as const) {
      const { res } = await get(path);
      expect([path, res.status]).toEqual([path, status]);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("a store fault is a 503 that is not cached, and /hc still answers", async () => {
    const a = await asset("fault");
    await harness.putFault(a.key);
    const { res } = await get(`/assets?h=${a.hash}`);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await get("/hc")).res.status).toBe(200);
  });
}

/** Returns the base record bytes of OTA update `updateId`, whose launch bundle has `hash`. */
export function baseRecord(updateId: string, hash: string): Uint8Array<ArrayBuffer> {
  return encodeBaseRecord({
    kind: "update",
    updateId,
    runtimeVersion: "1.0.0",
    platform: "ios",
    launchAsset: { hash },
  });
}

interface Pair {
  readonly base: Uint8Array<ArrayBuffer>;
  readonly target: Uint8Array<ArrayBuffer>;
  readonly patch: Uint8Array<ArrayBuffer>;
  readonly baseHash: string;
  readonly targetHash: string;
  readonly path: string;
  readonly bundleKey: string;
  readonly patchKey: string;
}

export async function pair(
  base: Uint8Array<ArrayBuffer>,
  target: Uint8Array<ArrayBuffer>,
  patch: Uint8Array<ArrayBuffer>,
): Promise<Pair> {
  const [baseHash, targetHash] = await Promise.all([
    sha256Base64Url(base),
    sha256Base64Url(target),
  ]);
  const hex = contentKey(targetHash);
  return {
    base,
    target,
    patch,
    baseHash,
    targetHash,
    path: `/bundles/${hex}`,
    bundleKey: `bundles/${hex}`,
    patchKey: patchKey(contentKey(baseHash), hex),
  };
}

/** Registers the `/bundles` patch negotiation tests every runtime must pass. */
export function bundleCases(harness: Harness): void {
  // Workers storage is shared by every case in a file, so each case uses its own update IDs, and only cases that
  // never fault or drop a bundle or patch key share a golden pair.
  let next = 0;
  const uuid = () => `00000000-0000-4000-8000-${(++next).toString(16).padStart(12, "0")}`;
  const golden = (name: string) =>
    pair(
      fixture(`patch-${name}.base`),
      fixture(`patch-${name}.target`),
      fixture(`patch-${name}.bsdiff`),
    );
  /** A pair of its own for `label`, with opaque patch bytes that are never applied. */
  const own = async (label: string) =>
    pair(
      (await asset(`${label} base`)).bytes,
      (await asset(`${label} target`)).bytes,
      new Uint8Array(new TextEncoder().encode(`${label} patch`)),
    );

  /** Seeds `p` and two fresh base records; returns the headers of a client patching between them. */
  const seed = async (p: Pair, { bundle = true, patch = true } = {}) => {
    const current = uuid();
    const requested = uuid();
    await harness.put(baseKey(current), baseRecord(current, p.baseHash));
    await harness.put(baseKey(requested), baseRecord(requested, p.targetHash));
    if (bundle) await harness.put(p.bundleKey, p.target);
    if (patch) await harness.put(p.patchKey, p.patch);
    const headers: Record<string, string> = {
      "a-im": "bsdiff",
      "expo-current-update-id": current,
      "expo-requested-update-id": requested,
    };
    return { current, requested, headers };
  };
  /** `headers` with `change` applied; an undefined value drops that header. */
  const edit = (headers: Record<string, string>, change: Record<string, string | undefined>) =>
    Object.fromEntries(
      Object.entries({ ...headers, ...change }).filter(
        (e): e is [string, string] => e[1] !== undefined,
      ),
    );
  const get = async (path: string, headers: Record<string, string>, method = "GET") => {
    const res =
      method === "GET"
        ? await harness.request(path, headers)
        : await harness.fetch(path, { method, headers });
    return { res, body: new Uint8Array(await res.arrayBuffer()) };
  };

  type Got = Awaited<ReturnType<typeof get>>;
  /** Asserts a 226 carrying exactly `p`'s stored patch, based on `current`. */
  const expectPatch = ({ res, body }: Got, p: Pair, current: string, head = false) => {
    expect(res.status).toBe(226);
    expect(body).toEqual(head ? new Uint8Array() : p.patch);
    expect(res.headers.get("im")).toBe("bsdiff");
    expect(res.headers.get("expo-base-update-id")).toBe(current);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe(BUNDLE_VARY);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe(String(p.patch.length));
  };
  /** Asserts the client's own check: the patch applied to the base hashes to the requested path. */
  const expectApplies = async ({ body }: Got, p: Pair) => {
    const out = new Uint8Array(applyBsdiff(p.base, body, p.target.length));
    expect(`/bundles/${contentKey(await sha256Base64Url(out))}`).toBe(p.path);
  };
  /** Asserts a 200 carrying `p`'s full target bundle. */
  const expectFull = ({ res, body }: Got, p: Pair, head = false) => {
    expect(res.status).toBe(200);
    expect(body).toEqual(head ? new Uint8Array() : p.target);
    expect(res.headers.get("content-type")).toBe("application/javascript");
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(res.headers.get("vary")).toBe(BUNDLE_VARY);
    expect(res.headers.get("content-length")).toBe(String(p.target.length));
    for (const name of ["im", "expo-base-update-id"]) {
      expect([name, res.headers.get(name)]).toEqual([name, null]);
    }
  };
  const expectFailure = ({ res }: Got, status: number) => {
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
  };

  test("a registered base and a stored patch get a 226 that applies to the requested bundle", async () => {
    const p = await golden("text");
    const { current, headers } = await seed(p);
    const got = await get(p.path, headers);
    expectPatch(got, p, current);
    await expectApplies(got, p);
  });

  test("uppercase update IDs get a 226 based on the lowercase current ID", async () => {
    const p = await golden("text");
    const { current, requested } = await seed(p);
    const got = await get(p.path, {
      "a-im": "bsdiff",
      "expo-current-update-id": current.toUpperCase(),
      "expo-requested-update-id": requested.toUpperCase(),
    });
    expectPatch(got, p, current);
  });

  test.each([
    "BSDIFF",
    "gzip, bsdiff",
    "bsdiff;q=1",
    "bsdiff; Q=0.5",
    "bsdiff;q=0.001",
    'gzip;note="a, b", bsdiff',
  ])("A-IM %j gets a 226", async (aIm) => {
    const p = await golden("text");
    const { current, headers } = await seed(p);
    expectPatch(await get(p.path, { ...headers, "a-im": aIm }), p, current);
  });

  test("an embedded build's base record gets a 226 that applies to its bundle", async () => {
    const p = await golden("text");
    const embedded = fixture("base-embedded-patch.json");
    const { updateId, launchAsset } = decodeBaseRecord(embedded);
    expect(contentKey(launchAsset.hash)).toBe(contentKey(p.baseHash));
    const { requested } = await seed(p);
    await harness.put(baseKey(updateId), embedded);
    const got = await get(p.path, {
      "a-im": "bsdiff",
      "expo-current-update-id": updateId,
      "expo-requested-update-id": requested,
    });
    expectPatch(got, p, updateId);
    await expectApplies(got, p);
  });

  test("HEAD on the 226 and the 200 paths answers their headers with no body", async () => {
    const p = await golden("text");
    const { current, headers } = await seed(p);
    expectPatch(await get(p.path, headers, "HEAD"), p, current, true);
    expectFull(await get(p.path, edit(headers, { "a-im": undefined }), "HEAD"), p, true);
  });

  test.each<
    [string, (ids: { current: string; requested: string }) => Record<string, string | undefined>]
  >([
    ["no A-IM", () => ({ "a-im": undefined })],
    ["A-IM gzip", () => ({ "a-im": "gzip" })],
    ["A-IM bsdiff;q=0", () => ({ "a-im": "bsdiff;q=0" })],
    ["A-IM bsdiff;q=0.000", () => ({ "a-im": "bsdiff;q=0.000" })],
    ["A-IM bsdiff;q=x", () => ({ "a-im": "bsdiff;q=x" })],
    ["A-IM bsdiff;q=1.5", () => ({ "a-im": "bsdiff;q=1.5" })],
    ["bsdiff only inside a quoted parameter", () => ({ "a-im": 'gzip;note="x, bsdiff, y"' })],
    ["bsdiff after an escaped quote", () => ({ "a-im": 'gzip;note="a\\", bsdiff"' })],
    ["bsdiff inside an unterminated quote", () => ({ "a-im": 'gzip;note="x, bsdiff' })],
    ["no current ID", () => ({ "expo-current-update-id": undefined })],
    ["an empty current ID", () => ({ "expo-current-update-id": "" })],
    ["a malformed current ID", ({ current }) => ({ "expo-current-update-id": current.slice(1) })],
    [
      "a repeated current ID",
      ({ current }) => ({ "expo-current-update-id": `${current}, ${current}` }),
    ],
    ["no requested ID", () => ({ "expo-requested-update-id": undefined })],
    ["an empty requested ID", () => ({ "expo-requested-update-id": "" })],
    [
      "a malformed requested ID",
      ({ requested }) => ({ "expo-requested-update-id": `${requested}0` }),
    ],
    [
      "a repeated requested ID",
      ({ requested }) => ({ "expo-requested-update-id": `${requested}, ${requested}` }),
    ],
    ["an unknown current base", () => ({ "expo-current-update-id": uuid() })],
    ["an unknown requested base", () => ({ "expo-requested-update-id": uuid() })],
    [
      "a requested base naming another bundle",
      ({ current }) => ({ "expo-requested-update-id": current }),
    ],
  ])("%s gets the full bundle", async (_, change) => {
    const p = await golden("text");
    const { headers, current, requested } = await seed(p);
    expectFull(await get(p.path, edit(headers, change({ current, requested }))), p);
  });

  test("a missing patch gets the full bundle", async () => {
    const p = await own("no patch");
    const { headers } = await seed(p, { patch: false });
    expectFull(await get(p.path, headers), p);
  });

  test("a patch the store fails to read gets the full bundle", async () => {
    const p = await own("patch fault");
    const { headers } = await seed(p, { patch: false });
    await harness.putFault(p.patchKey);
    expectFull(await get(p.path, headers), p);
  });

  const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));
  describe.each(["current", "requested"] as const)("a %s base record", (which) => {
    test.each<[string, (id: string, hash: string) => Uint8Array<ArrayBuffer>]>([
      ["of malformed JSON", () => utf8('{"version":1,')],
      [
        "of version 2",
        (id, hash) =>
          utf8(
            new TextDecoder().decode(baseRecord(id, hash)).replace('"version":1', '"version":2'),
          ),
      ],
      ["one byte over the limit", () => new Uint8Array(MAX_BASE_BYTES + 1).fill(0x20)],
      ["naming another update ID than its key", (_, hash) => baseRecord(uuid(), hash)],
    ])("%s gets the full bundle", async (_, record) => {
      const p = await golden("text");
      const ids = await seed(p);
      const hash = which === "current" ? p.baseHash : p.targetHash;
      await harness.put(baseKey(ids[which]), record(ids[which], hash));
      expectFull(await get(p.path, ids.headers), p);
    });

    test("the store fails to read gets the full bundle", async () => {
      const p = await golden("text");
      const ids = await seed(p);
      await harness.putFault(baseKey(ids[which]));
      expectFull(await get(p.path, ids.headers), p);
    });
  });

  // Each uses a golden pair no other case stores, so a usable patch is present and must not mask the result.
  test("an absent bundle is 404 and not cached, even with a patch for it", async () => {
    const p = await golden("binary");
    const { headers } = await seed(p, { bundle: false });
    expectFailure(await get(p.path, headers), 404);
  });

  test("a bundle the store fails to read is 503 and not cached, even with a patch for it", async () => {
    const p = await golden("empty-base");
    const { headers } = await seed(p, { bundle: false });
    await harness.putFault(p.bundleKey);
    expectFailure(await get(p.path, headers), 503);
  });

  test("a malformed path is 400 and not cached, even with A-IM", async () => {
    const p = await golden("text");
    const { headers } = await seed(p);
    expectFailure(await get(p.path.toUpperCase().replace("/BUNDLES/", "/bundles/"), headers), 400);
  });
}

const RUNTIME = "1.0.0";
const BOUNDARY = "tide_fixture_boundary";
const UPDATE_ID = "0f6a9a3e-6c1b-4c4e-9d55-2b8f3f7c1a90"; // manifest.json's id
const NEW_ID = "3b1d7c52-9e4a-4f08-a6c3-71d2e5b98f14"; // manifest-next.json's id, every rollout's new side
const EMBEDDED_ID = "6e0c1b9a-3f7d-4a2e-8b5c-9d1e2f3a4b5c";
const STOCK_ACCEPT = "multipart/mixed,application/expo+json,application/json";

/** Registers the `/manifest` behaviour tests every runtime must pass. */
export function manifestCases(harness: Harness): void {
  const MANIFEST = fixture("manifest.reply.json");
  const ROLLBACK = fixture("rollback.reply.json");
  const NO_UPDATE = fixture("no-update.reply.json");

  /** The headers a stock iOS client sends for `channel`; an undefined value drops that header. */
  const headers = (channel: string, change: Record<string, string | undefined> = {}) => {
    const all: Record<string, string | undefined> = {
      accept: STOCK_ACCEPT,
      "expo-protocol-version": "1",
      "expo-platform": "ios",
      "expo-runtime-version": RUNTIME,
      "expo-channel-name": channel,
      ...change,
    };
    return Object.fromEntries(
      Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined),
    );
  };
  const get = async (channel: string, change?: Record<string, string | undefined>) => {
    const res = await harness.request("/manifest", headers(channel, change));
    return { res, body: new Uint8Array(await res.arrayBuffer()) };
  };
  const pointer = (channel: string, record: Uint8Array<ArrayBuffer>, platform = "ios") =>
    harness.put(replyKey(channel, RUNTIME, platform), record);
  const multipart = (record: Uint8Array) => decodeStoredReply(record).body;

  /** Asserts a 200 that carries `record`'s exact body and the reply headers. */
  const expectReply = ({ res, body }: { res: Response; body: Uint8Array }, record: Uint8Array) => {
    const reply = decodeStoredReply(record);
    expect(res.status).toBe(200);
    expect(body).toEqual(reply.body);
    expect(res.headers.get("content-type")).toBe(`multipart/mixed; boundary=${reply.boundary}`);
    expect(res.headers.get("expo-protocol-version")).toBe("1");
    expect(res.headers.get("expo-sfv-version")).toBe("0");
    expect(res.headers.get("cache-control")).toBe("private, max-age=0");
    expect(res.headers.get("expo-manifest-filters")).toBe(
      reply.kind === "manifest" ? reply.manifestFilters : null,
    );
  };
  const expectFailure = ({ res }: { res: Response }, status: number) => {
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
  };

  // Workers storage is isolated per file, not per test, so each case uses its own channel.
  beforeEach(async () => {
    await harness.put(NO_UPDATE_KEY, NO_UPDATE);
  });

  test("a manifest pointer serves its stored bytes, and the manifest verifies against the certificate", async () => {
    await pointer("m-served", MANIFEST);
    const got = await get("m-served");
    expectReply(got, MANIFEST);
    expect(got.res.headers.get("expo-manifest-filters")).toBe('branch="main"');
    expect(got.body).toEqual(fixture("manifest.multipart"));
    const [manifest] = parseMultipart(got.body, BOUNDARY);
    expect(manifest?.name).toBe("manifest");
    const key = await certificatePublicKey(new TextDecoder().decode(fixture("certificate.pem")));
    await expect(
      verifyExpoSignature(
        manifest?.body ?? new Uint8Array(),
        manifest?.signature ?? "",
        key,
        "main",
      ),
    ).resolves.toBeUndefined();
  });

  describe("a rollback pointer", () => {
    test("serves the signed directive without filters", async () => {
      await pointer("rb-served", ROLLBACK);
      const got = await get("rb-served");
      expectReply(got, ROLLBACK);
      expect(got.body).toEqual(fixture("rollback.multipart"));
    });

    // The client may have a downloaded OTA update queued; applying the directive's commitTime stops it launching.
    test("serves the directive to a client running its embedded update", async () => {
      await pointer("rb-embedded", ROLLBACK);
      const got = await get("rb-embedded", {
        "expo-current-update-id": EMBEDDED_ID,
        "expo-embedded-update-id": EMBEDDED_ID,
      });
      expectReply(got, ROLLBACK);
      expect(got.body).toEqual(fixture("rollback.multipart"));
    });

    test("serves the directive to a client running another update", async () => {
      await pointer("rb-other", ROLLBACK);
      const ids = { "expo-current-update-id": UPDATE_ID, "expo-embedded-update-id": EMBEDDED_ID };
      expectReply(await get("rb-other", ids), ROLLBACK);
    });
  });

  test("no pointer serves the stored no-update bytes", async () => {
    const got = await get("no-pointer");
    expectReply(got, NO_UPDATE);
    expect(got.body).toEqual(fixture("no-update.multipart"));
  });

  test.each([UPDATE_ID, UPDATE_ID.toUpperCase()])(
    "a client already running the pointer's update %s gets no-update",
    async (current) => {
      await pointer("m-current", MANIFEST);
      expectReply(await get("m-current", { "expo-current-update-id": current }), NO_UPDATE);
    },
  );

  test("a bucket mid leaf rotation serves each stored chained body byte for byte", async () => {
    // The pointer keeps the intermediate's leaf; reply/no-update was renewed under a second leaf of the same root.
    const chained = encodeStoredReply({
      kind: "manifest",
      updateId: "0f6a9a3e-6c1b-4c4e-9d55-2b8f3f7c1a90",
      boundary: BOUNDARY,
      manifestFilters: "",
      body: fixture("chain.multipart"),
    });
    const renewed = encodeStoredReply({
      kind: "noUpdateAvailable",
      boundary: BOUNDARY,
      body: fixture("chain-short.multipart"),
    });
    await harness.put(NO_UPDATE_KEY, renewed);
    await pointer("rotating", chained);
    const manifest = await get("rotating");
    expectReply(manifest, chained);
    expect(manifest.body).toEqual(fixture("chain.multipart"));
    const fallback = await get("rotating-none");
    expectReply(fallback, renewed);
    expect(fallback.body).toEqual(fixture("chain-short.multipart"));
  });

  test("a client running another update gets the manifest", async () => {
    await pointer("m-other", MANIFEST);
    expectReply(await get("m-other", { "expo-current-update-id": EMBEDDED_ID }), MANIFEST);
  });

  test("iOS and Android replies under one channel and runtime are each served", async () => {
    await pointer("two-platforms", MANIFEST, "ios");
    await pointer("two-platforms", ROLLBACK, "android");
    expectReply(await get("two-platforms"), MANIFEST);
    expectReply(await get("two-platforms", { "expo-platform": "android" }), ROLLBACK);
  });

  test("channel no-update has its own pointer beside the fallback", async () => {
    await pointer("no-update", MANIFEST);
    expectReply(await get("no-update"), MANIFEST);
    expectReply(await get("no-update-other"), NO_UPDATE);
  });

  test("channels differing only in case have their own pointers", async () => {
    await pointer("Case", MANIFEST);
    await pointer("case", ROLLBACK);
    expectReply(await get("Case"), MANIFEST);
    expectReply(await get("case"), ROLLBACK);
  });

  test.each(["e".repeat(64), "a.b_c+d-e", "..."])("channel %s reaches its pointer", async (c) => {
    await pointer(c, MANIFEST);
    expectReply(await get(c), MANIFEST);
  });

  test.each(["1.0.0(1)", "exposdk:57.0.0"])("runtime %s reaches its pointer", async (runtime) => {
    await harness.put(replyKey("main", runtime, "ios"), MANIFEST);
    expectReply(await get("main", { "expo-runtime-version": runtime }), MANIFEST);
  });

  test.each<[string, Record<string, string | undefined>]>([
    ["a missing expo-platform", { "expo-platform": undefined }],
    ["an empty expo-platform", { "expo-platform": "" }],
    ["expo-platform IOS", { "expo-platform": "IOS" }],
    ["expo-platform web", { "expo-platform": "web" }],
    ["a mismatched expo-app-id", { "expo-app-id": "other-app" }],
    ["a missing expo-channel-name", { "expo-channel-name": undefined }],
    ["a missing expo-runtime-version", { "expo-runtime-version": undefined }],
  ])("%s is 400 and not cached", async (_, change) => {
    await pointer("bad-request", MANIFEST);
    expectFailure(await get("bad-request", change), 400);
  });

  test("a missing channel names the header", async () => {
    const { body } = await get("x", { "expo-channel-name": undefined });
    expect(new TextDecoder().decode(body)).toBe("expo-channel-name is missing\n");
  });

  test.each(["tide-test", ""])("expo-app-id %j is served", async (id) => {
    await pointer("app-id", MANIFEST);
    expectReply(await get("app-id", { "expo-app-id": id }), MANIFEST);
  });

  test.each<[string, Record<string, string | undefined>]>([
    ["expo-protocol-version 0", { "expo-protocol-version": "0" }],
    ["expo-protocol-version 2", { "expo-protocol-version": "2" }],
    ["accept application/expo+json", { accept: "application/expo+json" }],
    ["accept application/json", { accept: "application/json" }],
  ])("%s is 406 and not cached", async (_, change) => {
    await pointer("not-acceptable", MANIFEST);
    expectFailure(await get("not-acceptable", change), 406);
  });

  test.each<[string, Record<string, string | undefined>]>([
    ["no accept", { accept: undefined }],
    ["an empty accept, which is no accept", { accept: "" }],
    ["accept */*", { accept: "*/*" }],
    ["accept multipart/*", { accept: "multipart/*" }],
    ["accept Multipart/Mixed", { accept: "Multipart/Mixed" }],
    [
      "accept multipart/mixed;q=0, which parameters do not change",
      { accept: "multipart/mixed;q=0" },
    ],
    ["no expo-protocol-version", { "expo-protocol-version": undefined }],
    ["an empty expo-protocol-version, which is none", { "expo-protocol-version": "" }],
  ])("%s is served", async (_, change) => {
    await pointer("acceptable", MANIFEST);
    expectReply(await get("acceptable", change), MANIFEST);
  });

  // Each case seeds the manifest where a naive join of the headers would point, and must not be served it.
  test.each<[string, string, string]>([
    ["a channel with /", "a/b", RUNTIME],
    ["channel ..", "..", RUNTIME],
    ["channel .", ".", RUNTIME],
    ["a channel that normalises to another", "x/../escape", RUNTIME],
    ["a channel with a space", "a b", RUNTIME],
    ["a 65-character channel", "f".repeat(65), RUNTIME],
    ["a repeated channel header", "a, b", RUNTIME],
    ["runtime ../x", "main", "../x"],
  ])("%s cannot reach a stored key", async (_, channel, runtime) => {
    await harness.putRaw(`reply/${channel}/${runtime}/ios`, MANIFEST);
    if (channel === "x/../escape") await pointer("escape", MANIFEST);
    const got = await get(channel, { "expo-runtime-version": runtime });
    expectFailure(got, 400);
    expect(got.body).not.toEqual(multipart(MANIFEST));
  });

  describe("503, not cached", () => {
    test("no pointer and no stored no-update", async () => {
      await harness.remove(NO_UPDATE_KEY);
      expectFailure(await get("no-fallback"), 503);
    });

    test("a current client and no stored no-update", async () => {
      await pointer("current-no-fallback", MANIFEST);
      await harness.remove(NO_UPDATE_KEY);
      expectFailure(await get("current-no-fallback", { "expo-current-update-id": UPDATE_ID }), 503);
    });

    const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));
    const unknownVersion = utf8(
      new TextDecoder().decode(MANIFEST).replace('"version":1', '"version":3'),
    );
    test.each<[string, Uint8Array<ArrayBuffer>]>([
      ["malformed JSON", utf8('{"version":1,')],
      ["an unknown version", unknownVersion],
      ["the wrong kind", NO_UPDATE],
      ["one byte over the limit", new Uint8Array(MAX_REPLY_BYTES + 1)],
    ])("%s at the pointer", async (_, record) => {
      await pointer("bad-pointer", record);
      expectFailure(await get("bad-pointer"), 503);
    });

    test.each<[string, Uint8Array<ArrayBuffer>]>([
      ["malformed JSON", utf8('{"version":1,')],
      ["an unknown version", unknownVersion],
      ["the wrong kind", ROLLBACK],
    ])("%s at reply/no-update", async (_, record) => {
      await harness.put(NO_UPDATE_KEY, record);
      expectFailure(await get("bad-fallback"), 503);
    });

    test("a store fault at the pointer", async () => {
      await harness.putFault(replyKey("fault", RUNTIME, "ios"));
      expectFailure(await get("fault"), 503);
    });

    test("a store fault at reply/no-update", async () => {
      await harness.putFault(NO_UPDATE_KEY);
      expectFailure(await get("fault-fallback"), 503);
    });
  });

  test("a record of exactly the limit is served", async () => {
    const reply = decodeStoredReply(MANIFEST) as Extract<StoredReply, { kind: "manifest" }>;
    const overhead = encodeStoredReply({ ...reply, body: new Uint8Array([0x61]) }).length - 1;
    const body = new Uint8Array(MAX_REPLY_BYTES - overhead).fill(0x61);
    const record = encodeStoredReply({ ...reply, body });
    expect(record.length).toBe(MAX_REPLY_BYTES);
    await pointer("at-limit", record);
    const got = await get("at-limit");
    expect(got.res.status).toBe(200);
    expect(got.body).toEqual(body);
  });

  describe("a rollout pointer", () => {
    const NEXT = fixture("manifest-next.reply.json");
    const ON_MANIFEST = fixture("rollout-manifest.reply.json"); // 12.5%, earlier manifest.reply.json
    const ON_ROLLBACK = fixture("rollout-rollback.reply.json"); // 50%, earlier rollback.reply.json
    const ON_NONE = fixture("rollout-none.reply.json"); // 0.01%, no earlier reply
    // Each earlier variant: the rollout golden and the version-1 record a plain pointer would hold instead.
    const EARLIER: readonly [
      string,
      Uint8Array<ArrayBuffer>,
      Uint8Array<ArrayBuffer> | undefined,
    ][] = [
      ["manifest", ON_MANIFEST, MANIFEST],
      ["rollback", ON_ROLLBACK, ROLLBACK],
      ["absent", ON_NONE, undefined],
    ];
    /** `record` with its percentage replaced; the codec only re-encodes the same sides. */
    const atPercent = (record: Uint8Array, percent: number) =>
      encodeRollout({ ...(decodePointer(record) as Rollout), percent });
    /** A reply as bytes: status, every header but `date`, which marks when it was sent, and the body. */
    const wire = async (channel: string, change: Record<string, string | undefined>) => {
      const { res, body } = await get(channel, change);
      const headers = [...res.headers].filter(([name]) => name !== "date");
      return { status: res.status, headers, body };
    };
    const ids = (client: string | undefined, current: string | undefined) => ({
      "eas-client-id": client,
      "expo-current-update-id": current,
    });

    test.each(EARLIER)(
      "at 0%% with an earlier %s, every request gets what the earlier record would give",
      async (name, rollout, earlier) => {
        await pointer(`r0-${name}`, atPercent(rollout, 0));
        if (earlier !== undefined) await pointer(`r0-${name}-v1`, earlier);
        for (const client of [CLIENT_LOW, CLIENT_HIGH, undefined]) {
          for (const current of [undefined, EMBEDDED_ID, UPDATE_ID]) {
            const change = ids(client, current);
            expect([client, current, await wire(`r0-${name}`, change)]).toEqual([
              client,
              current,
              await wire(`r0-${name}-v1`, change),
            ]);
          }
        }
      },
    );

    // The new-update guard: a device on the new update must not be moved back by the earlier reply.
    test.each(EARLIER)(
      "at 0%% with an earlier %s, a device on the new update gets no-update",
      async (name, rollout, earlier) => {
        await pointer(`r0-guard-${name}`, atPercent(rollout, 0));
        if (earlier !== undefined) await pointer(`r0-guard-${name}-v1`, earlier);
        for (const client of [CLIENT_LOW, CLIENT_HIGH, undefined]) {
          const change = ids(client, NEW_ID);
          const got = await get(`r0-guard-${name}`, change);
          expectReply(got, NO_UPDATE);
          const plain = await get(`r0-guard-${name}-v1`, change);
          if (earlier === undefined) expectReply(plain, NO_UPDATE);
          else expect(plain.body).not.toEqual(got.body);
        }
      },
    );

    test.each(EARLIER)(
      "at 100%% with an earlier %s, every request gets what a plain pointer to the new reply gives",
      async (name, rollout) => {
        await pointer(`r100-${name}`, atPercent(rollout, 100));
        await pointer(`r100-${name}-v1`, NEXT);
        for (const client of [CLIENT_LOW, CLIENT_HIGH, undefined, "not-a-uuid"]) {
          for (const current of [undefined, UPDATE_ID, NEW_ID]) {
            const change = ids(client, current);
            expect([client, current, await wire(`r100-${name}`, change)]).toEqual([
              client,
              current,
              await wire(`r100-${name}-v1`, change),
            ]);
          }
        }
      },
    );

    test("each device gets its side's body, content-type and filters", async () => {
      await pointer("r-sides", ON_MANIFEST);
      const low = await get("r-sides", ids(CLIENT_LOW, EMBEDDED_ID));
      expectReply(low, NEXT);
      expect(low.body).toEqual(fixture("manifest-next.multipart"));
      expect(low.res.headers.get("content-type")).toBe(
        "multipart/mixed; boundary=tide_fixture_next",
      );
      expect(low.res.headers.get("expo-manifest-filters")).toBe('branch="next"');
      const high = await get("r-sides", ids(CLIENT_HIGH, EMBEDDED_ID));
      expectReply(high, MANIFEST);
      expect(high.body).toEqual(fixture("manifest.multipart"));
      expect(high.res.headers.get("expo-manifest-filters")).toBe('branch="main"');
      expectReply(await get("r-sides", ids(CLIENT_LOW.toUpperCase(), EMBEDDED_ID)), NEXT);
    });

    test.each<[string, string | undefined]>([
      ["no", undefined],
      ["an empty", ""],
      ["a malformed", "not-a-uuid"],
      ["a repeated", `${CLIENT_LOW}, ${CLIENT_LOW}`], // Each part alone is on the new side.
    ])("%s EAS-Client-ID gets the earlier side", async (_, client) => {
      await pointer("r-unusable", ON_MANIFEST);
      expectReply(await get("r-unusable", ids(client, EMBEDDED_ID)), MANIFEST);
    });

    test.each([CLIENT_LOW, CLIENT_HIGH])(
      "a device on the new update gets no-update on either side (%s)",
      async (client) => {
        await pointer("r-on-new", ON_MANIFEST);
        expectReply(await get("r-on-new", ids(client, NEW_ID)), NO_UPDATE);
        expectReply(await get("r-on-new", ids(client, NEW_ID.toUpperCase())), NO_UPDATE);
      },
    );

    test("a device on the earlier manifest gets no-update on the earlier side and the new one on the new side", async () => {
      await pointer("r-on-earlier", ON_MANIFEST);
      expectReply(await get("r-on-earlier", ids(CLIENT_HIGH, UPDATE_ID)), NO_UPDATE);
      expectReply(await get("r-on-earlier", ids(CLIENT_LOW, UPDATE_ID)), NEXT);
    });

    test("an earlier rollback is served to the earlier side, even to a device on its embedded update", async () => {
      await pointer("r-rollback", ON_ROLLBACK);
      expectReply(await get("r-rollback", ids(CLIENT_HIGH, undefined)), ROLLBACK);
      const embedded = {
        ...ids(CLIENT_HIGH, EMBEDDED_ID),
        "expo-embedded-update-id": EMBEDDED_ID,
      };
      const got = await get("r-rollback", embedded);
      expectReply(got, ROLLBACK);
      expect(got.body).toEqual(fixture("rollback.multipart"));
      expectReply(await get("r-rollback", ids(CLIENT_LOW, EMBEDDED_ID)), NEXT);
    });

    test("an absent earlier reply serves no-update to the earlier side", async () => {
      await pointer("r-none", ON_NONE);
      const got = await get("r-none", ids(CLIENT_HIGH, EMBEDDED_ID));
      expectReply(got, NO_UPDATE);
      expect(got.body).toEqual(fixture("no-update.multipart"));
    });

    const text = new TextDecoder();
    const utf8 = (s: string) => new Uint8Array(new TextEncoder().encode(s));
    /** The 12.5% golden as a JSON object a case can break, then its UTF-8 bytes. */
    const broken = (change: (o: Record<string, unknown>) => Record<string, unknown>) =>
      utf8(JSON.stringify(change(JSON.parse(text.decode(ON_MANIFEST)) as Record<string, unknown>)));
    const noUpdateFields = () => {
      const { version: _, ...fields } = JSON.parse(text.decode(NO_UPDATE)) as Record<
        string,
        unknown
      >;
      return fields;
    };
    test.each<[string, () => Uint8Array<ArrayBuffer>]>([
      ["malformed version-2 JSON", () => utf8('{"version":2,')],
      ["an earlier no-update", () => broken((o) => ({ ...o, earlier: noUpdateFields() }))],
      ["another key order", () => broken(({ kind, ...rest }) => ({ ...rest, kind }))],
      [
        "one byte over the limit",
        () => {
          const bytes = new Uint8Array(MAX_REPLY_BYTES + 1).fill(0x20);
          bytes.set(ON_MANIFEST);
          return bytes;
        },
      ],
    ])("%s at the pointer is 503 and not cached", async (_, record) => {
      await pointer("r-bad", record());
      for (const client of [CLIENT_LOW, CLIENT_HIGH, undefined]) {
        expectFailure(await get("r-bad", ids(client, EMBEDDED_ID)), 503);
      }
    });

    test("a side that needs reply/no-update when it is missing is 503 and not cached", async () => {
      await pointer("r-no-fallback", ON_NONE);
      await harness.remove(NO_UPDATE_KEY);
      expectFailure(await get("r-no-fallback", ids(CLIENT_HIGH, EMBEDDED_ID)), 503);
    });
  });

  describe("a version-3 reply/no-update", () => {
    const BY_KEYID = "Expo-Expect-Signature";
    const IDS_NO_UPDATE = fixture("identities-no-update.reply.json"); // main, root: their no-updates
    const NEXT = fixture("manifest-next.reply.json");
    const UNUSABLE: readonly [string, string | undefined][] = [
      ["an absent", undefined],
      ["an empty", ""],
      ["a malformed", 'sig, keyid="main'],
      ["a token keyid in an", "sig, keyid=main"],
      ["an empty keyid in an", 'sig, keyid=""'],
      ["a numeric keyid in an", "sig, keyid=5"],
    ];
    /** The header a signing stock client sends; no keyid member when `keyid` is undefined. */
    const expectation = (keyid?: string) =>
      keyid === undefined
        ? 'sig, alg="rsa-v1_5-sha256"'
        : `sig, keyid="${keyid}", alg="rsa-v1_5-sha256"`;
    const as = (keyid: string | undefined, change: Record<string, string | undefined> = {}) => ({
      "expo-expect-signature": expectation(keyid),
      ...change,
    });
    const noUpdateOf = (keyid: string) => {
      const entry = (decodeNoUpdate(IDS_NO_UPDATE) as Identities).entries.get(keyid);
      if (entry === undefined) throw new Error(`no entry for ${keyid}`);
      return entry;
    };

    /** Asserts a 200 that carries `reply`'s exact body and headers, with `vary` only when it was picked by keyid. */
    const expectServed = (
      { res, body }: { res: Response; body: Uint8Array },
      reply: StoredReply,
      byKeyId = true,
    ) => {
      expect(res.status).toBe(200);
      expect(body).toEqual(reply.body);
      expect(res.headers.get("content-type")).toBe(`multipart/mixed; boundary=${reply.boundary}`);
      expect(res.headers.get("expo-protocol-version")).toBe("1");
      expect(res.headers.get("expo-sfv-version")).toBe("0");
      expect(res.headers.get("cache-control")).toBe("private, max-age=0");
      expect(res.headers.get("expo-manifest-filters")).toBe(
        reply.kind === "manifest" ? reply.manifestFilters : null,
      );
      expect(res.headers.get("vary")).toBe(byKeyId ? BY_KEYID : null);
    };
    /** Asserts a fixed 4xx that is not cached and holds no stored bytes. */
    const expectRefused = (
      { res, body }: { res: Response; body: Uint8Array },
      status: 400 | 404,
    ) => {
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(new TextDecoder().decode(body)).toBe(
        status === 400
          ? "expo-expect-signature must name a keyid\n"
          : "no reply is signed for this keyid\n",
      );
    };
    /** A reply as bytes: status, every header but `date`, which marks when it was sent, and the body. */
    const wire = async (channel: string, change: Record<string, string | undefined>) => {
      const { res, body } = await get(channel, change);
      const headers = [...res.headers].filter(([name]) => name !== "date");
      return { status: res.status, headers, body };
    };

    describe("a version-1 reply/no-update serves every keyid the same bytes", () => {
      const VARIANTS = [
        expectation("main"),
        expectation("root"),
        expectation("other"),
        expectation(),
        'sig, keyid="main',
        "sig, keyid=main",
      ];
      test.each([
        "manifest.reply.json",
        "rollback.reply.json",
        "rollout-manifest.reply.json",
        "rollout-rollback.reply.json",
        "rollout-none.reply.json",
        "no pointer",
      ])("%s", async (file) => {
        const channel = `v3-legacy-${file}`.replace(/\.reply\.json$/, "").replaceAll(" ", "-");
        if (file !== "no pointer") await pointer(channel, fixture(file));
        for (const client of [CLIENT_LOW, CLIENT_HIGH]) {
          for (const current of [undefined, UPDATE_ID, NEW_ID]) {
            const ids = { "eas-client-id": client, "expo-current-update-id": current };
            const plain = await wire(channel, ids);
            expect(plain.status).toBe(200);
            expect(plain.headers.some(([name]) => name === "vary")).toBe(false);
            for (const value of VARIANTS) {
              const got = await wire(channel, { ...ids, "expo-expect-signature": value });
              expect([value, got]).toEqual([value, plain]);
            }
          }
        }
      });
    });

    describe("with no pointer", () => {
      beforeEach(async () => {
        await harness.put(NO_UPDATE_KEY, IDS_NO_UPDATE);
      });

      test("serves each keyid its own no-update, and root to a header without a keyid", async () => {
        const main = await get("v3-absent", as("main"));
        expectServed(main, noUpdateOf("main"));
        expect(main.body).toEqual(fixture("no-update.multipart"));
        for (const keyid of ["root", undefined]) {
          const root = await get("v3-absent", as(keyid));
          expectServed(root, noUpdateOf("root"));
          expect(root.body).toEqual(fixture("second-no-update.multipart"));
          expect(root.res.headers.get("content-type")).toBe(
            "multipart/mixed; boundary=tide_fixture_second",
          );
        }
      });

      test("a keyid without an entry is 404 with a fixed body", async () => {
        expectRefused(await get("v3-absent", as("other")), 404);
      });

      test.each(UNUSABLE)("%s expo-expect-signature is 400 with a fixed body", async (_, value) => {
        expectRefused(await get("v3-absent", { "expo-expect-signature": value }), 400);
      });

      test("serves a keyid of 257 bytes its entry", async () => {
        const keyid = "k".repeat(257);
        await harness.put(
          NO_UPDATE_KEY,
          encodeIdentityNoUpdate(new Map([[keyid, noUpdateOf("main")]])),
        );
        expectServed(await get("v3-long", as(keyid)), noUpdateOf("main"));
      });

      // Node refuses a request head over 16 KiB with 431, before the app sees it.
      test("serves a keyid of escaped length MAX_KEYID_BYTES beside a stock client's other headers", async () => {
        const keyid = '"\\'.repeat(MAX_KEYID_BYTES / 4);
        const escaped = keyid.replace(/["\\]/g, "\\$&");
        expect(escaped.length).toBe(MAX_KEYID_BYTES);
        await harness.put(
          NO_UPDATE_KEY,
          encodeIdentityNoUpdate(new Map([[keyid, noUpdateOf("main")]])),
        );
        const got = await get("v3-longest", {
          "expo-expect-signature": `sig, keyid="${escaped}", alg="rsa-v1_5-sha256"`,
          "expo-api-version": "1",
          "expo-updates-environment": "PRODUCTION",
          "expo-json-error": "true",
          "expo-current-update-id": NEW_ID,
          "expo-embedded-update-id": EMBEDDED_ID,
          "expo-recent-failed-update-ids": `"${NEW_ID}"`,
          "expo-extra-params": 'build="1234", locale="en-US"',
          "eas-client-id": CLIENT_LOW,
          "user-agent": "okhttp/4.12.0",
        });
        expectServed(got, noUpdateOf("main"));
      });

      test("a record of exactly the version-3 limit is served", async () => {
        const write = (r: NoUpdateReply) => encodeIdentityNoUpdate(new Map([["main", r]]));
        const overhead = write({ ...noUpdateOf("main"), body: new Uint8Array([0x61]) }).length - 1;
        const noUpdate = {
          ...noUpdateOf("main"),
          body: new Uint8Array(MAX_IDENTITIES_BYTES - overhead).fill(0x61),
        };
        const bytes = write(noUpdate);
        expect(bytes.length).toBe(MAX_IDENTITIES_BYTES);
        await harness.put(NO_UPDATE_KEY, bytes);
        expectServed(await get("v3-at-limit", as("main")), noUpdate);
      });
    });

    describe("under a version-1 or version-2 pointer", () => {
      beforeEach(async () => {
        await harness.put(NO_UPDATE_KEY, IDS_NO_UPDATE);
      });

      // The pointer holds one identity: a request's keyid never routes it.
      test.each<[string, string, Uint8Array, Record<string, string>]>([
        ["manifest.reply.json", "v3-under-manifest", MANIFEST, {}],
        ["rollback.reply.json", "v3-under-rollback", ROLLBACK, {}],
        ["rollout-manifest.reply.json", "v3-under-new", NEXT, { "eas-client-id": CLIENT_LOW }],
        [
          "rollout-manifest.reply.json",
          "v3-under-earlier",
          MANIFEST,
          { "eas-client-id": CLIENT_HIGH },
        ],
      ])(
        "%s on %s serves every keyid the same bytes without vary",
        async (file, channel, served, ids) => {
          await pointer(channel, fixture(file));
          const replied = decodeStoredReply(served);
          for (const keyid of ["main", "root", "other", undefined]) {
            expectServed(await get(channel, as(keyid, ids)), replied, false);
          }
          expectServed(await get(channel, ids), replied, false);
        },
      );

      test("a pointer that needs no-update gives each keyid its own, 404 without an entry, 400 when unusable", async () => {
        await pointer("v3-current", MANIFEST);
        const on = (keyid: string | undefined) =>
          as(keyid, { "expo-current-update-id": UPDATE_ID });
        expectServed(await get("v3-current", on("main")), noUpdateOf("main"));
        expectServed(await get("v3-current", on("root")), noUpdateOf("root"));
        expectRefused(await get("v3-current", on("other")), 404);
        expectRefused(await get("v3-current", { "expo-current-update-id": UPDATE_ID }), 400);
      });

      test("a rollout with no earlier reply gives each keyid its own no-update on the earlier side", async () => {
        // At 12.5%, so CLIENT_LOW is on the new side.
        const none = decodePointer(fixture("rollout-none.reply.json")) as Rollout;
        await pointer("v3-rollout-none", encodeRollout({ ...none, percent: 12.5 }));
        for (const keyid of ["main", "root"]) {
          const earlier = await get("v3-rollout-none", as(keyid, { "eas-client-id": CLIENT_HIGH }));
          expectServed(earlier, noUpdateOf(keyid));
          const onNew = await get(
            "v3-rollout-none",
            as(keyid, { "eas-client-id": CLIENT_LOW, "expo-current-update-id": NEW_ID }),
          );
          expectServed(onNew, noUpdateOf(keyid));
          const fresh = await get("v3-rollout-none", as(keyid, { "eas-client-id": CLIENT_LOW }));
          expectServed(fresh, decodeStoredReply(NEXT), false);
        }
        expectRefused(
          await get("v3-rollout-none", as("other", { "eas-client-id": CLIENT_HIGH })),
          404,
        );
      });
    });

    describe("503, not cached", () => {
      const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));
      /** `record`'s first entry replaced by the version-1 golden `file`'s fields. */
      const withEntry = (record: Uint8Array, file: string) => {
        const o = JSON.parse(new TextDecoder().decode(record)) as { identities: unknown[] };
        const { version: _, ...fields } = JSON.parse(
          new TextDecoder().decode(fixture(file)),
        ) as Record<string, unknown>;
        o.identities[0] = { keyid: "main", ...fields };
        return utf8(JSON.stringify(o));
      };

      // Only reply/no-update holds one entry per keyid.
      test.each<[string, () => Uint8Array<ArrayBuffer>]>([
        ["a version-3 no-update", () => IDS_NO_UPDATE],
        ["a version-3 manifest record", () => withEntry(IDS_NO_UPDATE, "manifest.reply.json")],
      ])("%s at the pointer", async (_, record) => {
        await harness.put(NO_UPDATE_KEY, IDS_NO_UPDATE);
        await pointer("v3-pointer", record());
        for (const keyid of ["main", "root", undefined]) {
          expectFailure(await get("v3-pointer", as(keyid)), 503);
        }
      });

      test.each<[string, () => Uint8Array<ArrayBuffer>]>([
        ["a manifest entry", () => withEntry(IDS_NO_UPDATE, "manifest.reply.json")],
        [
          "one byte over the limit",
          () => {
            const bytes = new Uint8Array(MAX_IDENTITIES_BYTES + 1).fill(0x20);
            bytes.set(IDS_NO_UPDATE);
            return bytes;
          },
        ],
      ])("%s at reply/no-update", async (_, record) => {
        await harness.put(NO_UPDATE_KEY, record());
        expectFailure(await get("v3-bad-fallback", as("main")), 503);
      });
    });
  });
}
