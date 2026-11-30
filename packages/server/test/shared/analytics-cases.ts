import { beforeEach, expect, onTestFinished, test, vi } from "vitest";

import { NO_UPDATE_KEY, baseKey, replyKey } from "@tide-ota/protocol";

import type { DataPoint } from "../../src/core/analytics.ts";
import type { Harness } from "./server-cases.ts";
import { CLIENT_HIGH, CLIENT_LOW, fixture } from "./fixtures.ts";
import { baseRecord, pair } from "./server-cases.ts";

export type Fault = "throw" | "reject" | "hang";

/** One runtime's app with an analytics sink the test observes. */
export interface AnalyticsHarness extends Pick<Harness, "request" | "put" | "putFault"> {
  /** Returns the points written from now until the test ends; with `fault`, each write then fails that way. Once per test. */
  capture(fault?: Fault): () => readonly DataPoint[];
}

/** Returns a write that throws, rejects, or returns a promise that never settles. */
export function faultySink(fault: Fault): () => unknown {
  switch (fault) {
    case "throw":
      return () => {
        throw new Error("sink failed");
      };
    case "reject":
      return () => Promise.reject(new Error("sink failed"));
    case "hang":
      return () => new Promise<never>(() => undefined);
  }
}

const RUNTIME = "1.0.0";
const UPDATE_ID = "0f6a9a3e-6c1b-4c4e-9d55-2b8f3f7c1a90"; // manifest.json's id
const EMBEDDED_ID = "6e0c1b9a-3f7d-4a2e-8b5c-9d1e2f3a4b5c";
const NEW_ID = "3b1d7c52-9e4a-4f08-a6c3-71d2e5b98f14"; // manifest-next.json's id, every rollout's new side
const ID = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const encoder = new TextEncoder();

/** Asserts Workers Analytics Engine's per-point limits. */
function expectWithinLimits(point: DataPoint) {
  expect(point.indexes).toHaveLength(1);
  expect(encoder.encode(point.indexes[0]).length).toBeLessThanOrEqual(96);
  expect(point.blobs.length).toBeLessThanOrEqual(20);
  expect(point.doubles.length).toBeLessThanOrEqual(20);
  const blobBytes = point.blobs.reduce((n, b) => n + encoder.encode(b).length, 0);
  expect(blobBytes).toBeLessThanOrEqual(16 * 1024);
}

/** Registers the `/manifest` analytics tests every runtime must pass. */
export function analyticsCases(harness: AnalyticsHarness): void {
  const MANIFEST = fixture("manifest.reply.json");
  const ROLLBACK = fixture("rollback.reply.json");

  /** Sends a stock iOS request for `channel`; an undefined value drops that header. */
  const get = async (channel: string, change: Record<string, string | undefined> = {}) => {
    const all: Record<string, string | undefined> = {
      accept: "multipart/mixed,application/expo+json,application/json",
      "expo-protocol-version": "1",
      "expo-platform": "ios",
      "expo-runtime-version": RUNTIME,
      "expo-channel-name": channel,
      ...change,
    };
    const headers = Object.fromEntries(
      Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined),
    );
    const res = await harness.request("/manifest", headers);
    return { res, body: new Uint8Array(await res.arrayBuffer()) };
  };
  const pointer = (channel: string, record: Uint8Array<ArrayBuffer>, platform = "ios") =>
    harness.put(replyKey(channel, RUNTIME, platform), record);
  /** Returns the one point `send` records. */
  const onePoint = async (send: () => Promise<unknown>) => {
    const points = harness.capture();
    await send();
    expect(points()).toHaveLength(1);
    const [point] = points();
    if (point === undefined) throw new Error("no point");
    expectWithinLimits(point);
    return point;
  };

  beforeEach(async () => {
    await harness.put(NO_UPDATE_KEY, fixture("no-update.reply.json"));
  });

  test("a served manifest records one point in the documented layout", async () => {
    await pointer("an-manifest", MANIFEST);
    const point = await onePoint(() =>
      get("an-manifest", {
        "expo-current-update-id": EMBEDDED_ID,
        "expo-embedded-update-id": EMBEDDED_ID,
        "expo-recent-failed-update-ids": `"${ID(1)}", "${ID(2)}"`,
        "expo-fatal-error": "TypeError: undefined is not a function",
      }),
    );
    expect(point).toEqual({
      indexes: ["an-manifest"],
      blobs: ["manifest", "ios", RUNTIME, EMBEDDED_ID, EMBEDDED_ID, `${ID(1)},${ID(2)}`, "none"],
      doubles: [1],
    });
  });

  test("a served rollback records its kind and the platform", async () => {
    await pointer("an-rollback", ROLLBACK, "android");
    const point = await onePoint(() => get("an-rollback", { "expo-platform": "android" }));
    expect(point).toEqual({
      indexes: ["an-rollback"],
      blobs: ["rollBackToEmbedded", "android", RUNTIME, "", "", "", "none"],
      doubles: [0],
    });
  });

  test.each<[string, string | undefined]>([
    ["no pointer", undefined],
    ["a client running the pointer's update", UPDATE_ID],
  ])("no-update for %s records noUpdateAvailable", async (_, current) => {
    const channel = current === undefined ? "an-no-pointer" : "an-current";
    if (current !== undefined) await pointer(channel, MANIFEST);
    const point = await onePoint(() => get(channel, { "expo-current-update-id": current }));
    expect(point).toEqual({
      indexes: [channel],
      blobs: ["noUpdateAvailable", "ios", RUNTIME, current ?? "", "", "", "none"],
      doubles: [0],
    });
  });

  test("a 503 records one point with reply 503", async () => {
    await harness.putFault(replyKey("an-fault", RUNTIME, "ios"));
    let status = 0;
    const point = await onePoint(async () => {
      status = (await get("an-fault")).res.status;
    });
    expect(status).toBe(503);
    expect(point).toEqual({
      indexes: ["an-fault"],
      blobs: ["503", "ios", RUNTIME, "", "", "", "none"],
      doubles: [0],
    });
  });

  // They are answered before the reply decision, so they record nothing.
  test.each<[number, Record<string, string | undefined>]>([
    [400, { "expo-platform": "web" }],
    [400, { "expo-app-id": "other-app" }],
    [400, { "expo-channel-name": undefined }],
    [400, { "expo-runtime-version": "../x" }],
    [406, { "expo-protocol-version": "2" }],
    [406, { accept: "application/json" }],
  ])("a %i for %j records no point", async (status, change) => {
    await pointer("an-rejected", MANIFEST);
    const points = harness.capture();
    expect((await get("an-rejected", change)).res.status).toBe(status);
    expect(points()).toEqual([]);
  });

  const many = Array.from({ length: 200 }, (_, i) => `"${ID(i + 1)}"`).join(", ");
  test.each<[string, Record<string, string>, [string, string, string]]>([
    ["uppercase IDs", { current: UPDATE_ID.toUpperCase() }, [UPDATE_ID, "", ""]],
    ["a non-UUID ID", { current: "not-a-uuid", embedded: `${EMBEDDED_ID}0` }, ["", "", ""]],
    ["an oversized ID", { current: "a".repeat(8000) }, ["", "", ""]],
    ["a non-ASCII ID", { embedded: `${EMBEDDED_ID.slice(0, -1)}é` }, ["", "", ""]],
    ["a repeated ID", { current: `${UPDATE_ID}, ${EMBEDDED_ID}` }, ["", "", ""]],
    ["uppercase failed IDs", { failed: `"${UPDATE_ID.toUpperCase()}"` }, ["", "", UPDATE_ID]],
    [
      "200 failed IDs in 8 KB, of which the first 5 are kept",
      { failed: many },
      ["", "", [1, 2, 3, 4, 5].map(ID).join(",")],
    ],
    [
      "failed IDs with members that are not quoted UUIDs, which are dropped",
      {
        failed: [
          ID(1),
          '"not-a-uuid"',
          `"${ID(2)}";a=1`,
          `"${ID(3).slice(0, -1)}é"`,
          `"${ID(4)}0"`,
          `"${ID(5)}"`,
          `("${ID(6)}")`,
        ].join(", "),
      },
      ["", "", ID(5)],
    ],
    ["an oversized failed list with no UUID", { failed: "x".repeat(8000) }, ["", "", ""]],
  ])("%s are bounded", async (_, values, blobs) => {
    await pointer("an-bounds", MANIFEST);
    const point = await onePoint(() =>
      get("an-bounds", {
        "expo-current-update-id": values.current,
        "expo-embedded-update-id": values.embedded,
        "expo-recent-failed-update-ids": values.failed,
      }),
    );
    expect(point.blobs.slice(3, 6)).toEqual(blobs);
  });

  test.each<[string, string, Record<string, string | undefined>, [string, string]]>([
    ["the new side", "rollout-manifest", { client: CLIENT_LOW }, ["manifest", "new"]],
    ["the earlier side", "rollout-manifest", { client: CLIENT_HIGH }, ["manifest", "earlier"]],
    [
      "an absent earlier side",
      "rollout-none",
      { client: CLIENT_HIGH },
      ["noUpdateAvailable", "earlier"],
    ],
    [
      "the new side under the new-update guard",
      "rollout-manifest",
      { client: CLIENT_LOW, current: NEW_ID },
      ["noUpdateAvailable", "new"],
    ],
    ["no client ID", "rollout-manifest", {}, ["manifest", "earlier"]],
  ])("a rollout records %s", async (_, golden, values, [reply, side]) => {
    await pointer(`an-${golden}`, fixture(`${golden}.reply.json`));
    const point = await onePoint(() =>
      get(`an-${golden}`, {
        "eas-client-id": values.client,
        "expo-current-update-id": values.current,
      }),
    );
    expect([point.blobs[0], point.blobs[6]]).toEqual([reply, side]);
    // The client ID itself is never recorded.
    for (const id of [CLIENT_LOW, CLIENT_HIGH]) expect(point.blobs.join(",")).not.toContain(id);
  });

  test("a malformed rollout records side none with reply 503", async () => {
    await pointer("an-bad-rollout", new Uint8Array(encoder.encode('{"version":2,')));
    const point = await onePoint(() => get("an-bad-rollout", { "eas-client-id": CLIENT_LOW }));
    expect([point.blobs[0], point.blobs[6]]).toEqual(["503", "none"]);
  });

  const keyid = (id: string) => `sig, keyid="${id}", alg="rsa-v1_5-sha256"`;
  test.each<[string, string, string, Record<string, string>, [string, string]]>([
    ["main's new side", "rollout", "main", { "eas-client-id": CLIENT_LOW }, ["manifest", "new"]],
    [
      "root's earlier side",
      "rollout",
      "root",
      { "eas-client-id": CLIENT_HIGH },
      ["manifest", "earlier"],
    ],
    [
      "root's no-update on the new update",
      "rollout",
      "root",
      { "eas-client-id": CLIENT_LOW, "expo-current-update-id": NEW_ID },
      ["noUpdateAvailable", "new"],
    ],
    ["main's no-update with no pointer", "none", "main", {}, ["noUpdateAvailable", "none"]],
  ])("a version-3 no-update records %s", async (_, channel, id, change, [reply, side]) => {
    await harness.put(NO_UPDATE_KEY, fixture("identities-no-update.reply.json"));
    await pointer("an-v3-rollout", fixture("rollout-manifest.reply.json"));
    const point = await onePoint(() =>
      get(`an-v3-${channel}`, { ...change, "expo-expect-signature": keyid(id) }),
    );
    expect([point.blobs[0], point.blobs[6]]).toEqual([reply, side]);
  });

  test.each<[number, string | undefined]>([
    [400, "sig, keyid=main"],
    [404, keyid("other")],
  ])("a version-3 no-update's %i records no point", async (status, value) => {
    await harness.put(NO_UPDATE_KEY, fixture("identities-no-update.reply.json"));
    const points = harness.capture();
    const { res } = await get("an-v3-refused", { "expo-expect-signature": value });
    expect(res.status).toBe(status);
    expect(points()).toEqual([]);
  });

  test("a version-3 record at a pointer key records a 503", async () => {
    await harness.put(NO_UPDATE_KEY, fixture("identities-no-update.reply.json"));
    await pointer("an-v3-pointer", fixture("identities-no-update.reply.json"));
    const point = await onePoint(() =>
      get("an-v3-pointer", { "expo-expect-signature": keyid("main") }),
    );
    expect([point.blobs[0], point.blobs[6]]).toEqual(["503", "none"]);
  });

  // The largest point: an earlier-side rollback with every bounded field at its longest.
  test("the largest point is 352 bytes of blobs, 7 of them the side", async () => {
    const runtime = "r".repeat(64);
    await harness.put(
      replyKey("an-largest", runtime, "android"),
      fixture("rollout-rollback.reply.json"),
    );
    const point = await onePoint(() =>
      get("an-largest", {
        "expo-platform": "android",
        "expo-runtime-version": runtime,
        "eas-client-id": CLIENT_HIGH,
        "expo-current-update-id": EMBEDDED_ID,
        "expo-embedded-update-id": EMBEDDED_ID,
        "expo-recent-failed-update-ids": [1, 2, 3, 4, 5].map((n) => `"${ID(n)}"`).join(", "),
      }),
    );
    expect(point.blobs[0]).toBe("rollBackToEmbedded");
    expect(point.blobs[6]).toBe("earlier");
    expect(encoder.encode(point.blobs[6]).length).toBe(7);
    expect(point.blobs.reduce((n, b) => n + encoder.encode(b).length, 0)).toBe(352);
  });

  test("an oversized fatal error records only the flag", async () => {
    await pointer("an-fatal", MANIFEST);
    const point = await onePoint(() =>
      get("an-fatal", { "expo-fatal-error": `Error: ${"x".repeat(8000)}` }),
    );
    expect(point.doubles).toEqual([1]);
    expect(point.blobs.join("")).not.toContain("Error");
  });

  /** A reply as bytes: status, every header but `date`, which marks when it was sent, and the body. */
  const reply = async (channel: string) => {
    const { res, body } = await get(channel, { "expo-current-update-id": EMBEDDED_ID });
    const headers = [...res.headers].filter(([name]) => name !== "date");
    return { status: res.status, headers, body };
  };

  // A rejection left unhandled would end the Node process after the reply.
  test.each<Fault>(["throw", "reject", "hang"])(
    "a sink that %ss leaves 200 and 503 replies byte-identical, and a failure is logged",
    async (fault) => {
      await pointer("an-sink-ok", MANIFEST);
      await harness.putFault(replyKey("an-sink-503", RUNTIME, "ios"));
      const expected = [await reply("an-sink-ok"), await reply("an-sink-503")];
      expect(expected.map((r) => r.status)).toEqual([200, 503]);
      expect(expected[0]?.body).toEqual(fixture("manifest.multipart"));

      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      onTestFinished(() => {
        errors.mockRestore();
      });
      const points = harness.capture(fault);
      expect([await reply("an-sink-ok"), await reply("an-sink-503")]).toEqual(expected);
      expect(points().map((p) => p.blobs[0])).toEqual(["manifest", "503"]);
      const logged = errors.mock.calls.filter(([m]) => String(m).startsWith("analytics sink"));
      expect(logged).toEqual(
        fault === "hang"
          ? []
          : [["analytics sink failed: Error"], ["analytics sink failed: Error"]],
      );
    },
  );
}

/** One runtime's app recording the devices dataset under `deviceKey`, with a sink the test observes. */
export interface DeviceHarness extends Pick<Harness, "request" | "fetch" | "put"> {
  readonly deviceKey: string;
  /** Returns the devices points written from now until the test ends; with `fault`, each write then fails that way. */
  captureDevices(fault?: Fault): () => readonly DataPoint[];
}

/** Returns the install token of `clientId` on `date` (UTC `YYYY-MM-DD`), computed apart from the server's code. */
async function expectedToken(secret: string, date: string, clientId: string): Promise<string> {
  const sign = async (key: Uint8Array<ArrayBuffer>, data: string) => {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
  };
  const mac = await sign(await sign(new Uint8Array(encoder.encode(secret)), date), clientId);
  return Array.from(mac.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Registers the devices dataset tests every runtime must pass. */
export function deviceCases(harness: DeviceHarness): void {
  const MANIFEST = fixture("manifest.reply.json");
  const today = () => new Date().toISOString().slice(0, 10);
  /** Sends `send` and returns its devices points, with the tokens `clientIds` may have had around it. */
  const capture = async (send: () => Promise<unknown>, clientIds: readonly string[] = []) => {
    const points = harness.captureDevices();
    const before = today();
    await send();
    const after = today();
    // A request at midnight UTC may take either day's token.
    const tokens = async (id: string) =>
      new Set([
        await expectedToken(harness.deviceKey, before, id),
        await expectedToken(harness.deviceKey, after, id),
      ]);
    return { points: points(), tokens: await Promise.all(clientIds.map(tokens)) };
  };
  const manifest = (headers: Record<string, string> = {}) =>
    harness.request("/manifest", {
      accept: "multipart/mixed",
      "expo-protocol-version": "1",
      "expo-platform": "android",
      "expo-runtime-version": RUNTIME,
      "expo-channel-name": "dev-main",
      ...headers,
    });

  beforeEach(async () => {
    await harness.put(NO_UPDATE_KEY, fixture("no-update.reply.json"));
    await harness.put(replyKey("dev-main", RUNTIME, "android"), MANIFEST);
  });

  test("a check records the manifest point under the install token, with the channel last", async () => {
    const { points, tokens } = await capture(
      () =>
        manifest({
          "eas-client-id": CLIENT_LOW.toUpperCase(),
          "expo-current-update-id": EMBEDDED_ID,
          "expo-recent-failed-update-ids": `"${ID(1)}"`,
          "expo-fatal-error": "Error: secret user data",
        }),
      [CLIENT_LOW],
    );
    expect(points).toHaveLength(1);
    const [point] = points;
    expect(tokens[0]).toContain(point?.indexes[0]);
    expect(point?.blobs).toEqual([
      "manifest",
      "android",
      RUNTIME,
      EMBEDDED_ID,
      "",
      ID(1),
      "none",
      "dev-main",
    ]);
    expect(point?.doubles).toEqual([1]);
    expect(JSON.stringify(point)).not.toContain(CLIENT_LOW.slice(0, 8));
  });

  test("one install has one token a day, and two installs have two", async () => {
    const { points, tokens } = await capture(async () => {
      for (const id of [CLIENT_LOW, CLIENT_HIGH, CLIENT_LOW])
        await manifest({ "eas-client-id": id });
    }, [CLIENT_LOW, CLIENT_HIGH]);
    const [low, high, again] = points.map((p) => p.indexes[0]);
    expect(low).toBe(again);
    expect(low).not.toBe(high);
    expect(tokens[0]).toContain(low);
    expect(tokens[1]).toContain(high);
  });

  test.each<[string, Record<string, string>]>([
    ["no client ID", {}],
    ["a malformed client ID", { "eas-client-id": "not-a-uuid" }],
    ["a repeated client ID", { "eas-client-id": `${CLIENT_LOW}, ${CLIENT_HIGH}` }],
    ["a probe's client ID", { "eas-client-id": ID(42).toUpperCase() }],
  ])("a check with %s records no devices point", async (_, headers) => {
    const { points } = await capture(() => manifest(headers));
    expect(points).toEqual([]);
  });

  test("a refused check records no devices point", async () => {
    const { points } = await capture(() =>
      manifest({ "eas-client-id": CLIENT_LOW, "expo-protocol-version": "2" }),
    );
    expect(points).toEqual([]);
  });

  /** Seeds a bundle, a patch to it and both base records; returns its path and a patching client's headers. */
  const seedBundle = async (label: string) => {
    const bytes = (text: string) => new Uint8Array(encoder.encode(text));
    const p = await pair(
      bytes(`${label} base bundle`),
      bytes(`${label} target bundle, longer than its patch`),
      bytes(`${label} patch`),
    );
    const [current, requested] = label === "full" ? [ID(101), ID(102)] : [ID(103), ID(104)];
    await harness.put(baseKey(current), baseRecord(current, p.baseHash));
    await harness.put(baseKey(requested), baseRecord(requested, p.targetHash));
    await harness.put(p.bundleKey, p.target);
    await harness.put(p.patchKey, p.patch);
    const headers = {
      "eas-client-id": CLIENT_LOW,
      "expo-current-update-id": current,
      "expo-requested-update-id": requested,
    };
    return { p, headers, hex: p.bundleKey.slice("bundles/".length) };
  };

  test("a full bundle and a patch each record the bytes sent and the bundle's size", async () => {
    const full = await seedBundle("full");
    const patched = await seedBundle("patched");
    const statuses: number[] = [];
    const { points, tokens } = await capture(async () => {
      statuses.push((await harness.request(full.p.path, full.headers)).status);
      const patchHeaders = { ...patched.headers, "a-im": "bsdiff" };
      statuses.push((await harness.request(patched.p.path, patchHeaders)).status);
    }, [CLIENT_LOW]);
    expect(statuses).toEqual([200, 226]);
    expect(points.map((p) => p.blobs)).toEqual([
      ["bundle", full.hex, "full"],
      ["bundle", patched.hex, "patch"],
    ]);
    expect(points.map((p) => p.doubles)).toEqual([
      [full.p.target.length, full.p.target.length],
      [patched.p.patch.length, patched.p.target.length],
    ]);
    for (const point of points) expect(tokens[0]).toContain(point.indexes[0]);
  });

  test("a HEAD, a missing bundle and a request without a client ID record nothing", async () => {
    const { p, headers } = await seedBundle("full");
    const { points } = await capture(async () => {
      await (await harness.fetch(p.path, { method: "HEAD", headers })).arrayBuffer();
      await (await harness.request(`/bundles/${"0".repeat(64)}`, headers)).arrayBuffer();
      await (await harness.request(p.path, {})).arrayBuffer();
    });
    expect(points).toEqual([]);
  });

  test.each<Fault>(["throw", "reject", "hang"])(
    "a devices sink that %ss leaves replies byte-identical",
    async (fault) => {
      const { p, headers } = await seedBundle("full");
      const send = async () => {
        const check = await manifest({ "eas-client-id": CLIENT_LOW });
        const bundle = await harness.request(p.path, headers);
        return [
          check.status,
          new Uint8Array(await check.arrayBuffer()),
          bundle.status,
          new Uint8Array(await bundle.arrayBuffer()),
        ];
      };
      const expected = await send();
      expect(expected[1]).toEqual(fixture("manifest.multipart"));
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      onTestFinished(() => {
        errors.mockRestore();
      });
      const points = harness.captureDevices(fault);
      expect(await send()).toEqual(expected);
      expect(points()).toHaveLength(2);
    },
  );
}
