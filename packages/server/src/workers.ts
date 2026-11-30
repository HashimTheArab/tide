import { env } from "cloudflare:workers";

import type { Store } from "./core/store.ts";
import { createApp } from "./core/app.ts";

/** Returns a store over an R2 binding; only `get` is reachable, since a binding cannot be made read-only. */
function r2Store(bucket: Pick<R2Bucket, "get">): Store {
  return {
    async get(key) {
      const object = await bucket.get(key);
      if (object === null) return undefined;
      // Tide stores objects unencoded; an encoded one would reach clients as the wrong bytes.
      const encoding = object.httpMetadata?.contentEncoding;
      if (encoding !== undefined && encoding !== "identity") {
        await object.body.cancel();
        throw new Error(`R2 object ${key} has content-encoding ${encoding}`);
      }
      return { body: object.body as ReadableStream<Uint8Array>, size: object.size };
    },
  };
}

/** The devices dataset, when `TIDE_DEVICE_KEY` is set; the key without the binding fails at startup, not per request. */
function devicesFromEnv() {
  // A deployment may predate both, so neither is assumed.
  const { DEVICES, TIDE_DEVICE_KEY = "" } = env as Partial<Cloudflare.Env> & {
    TIDE_DEVICE_KEY?: string;
  };
  if (TIDE_DEVICE_KEY === "") return undefined;
  if (DEVICES === undefined) throw new Error("TIDE_DEVICE_KEY needs the DEVICES binding");
  return {
    key: TIDE_DEVICE_KEY,
    sink: (point: AnalyticsEngineDataPoint) => DEVICES.writeDataPoint(point),
  };
}

export default createApp(r2Store(env.BUCKET), {
  appId: env.TIDE_APP_ID,
  analytics: (point) => env.ANALYTICS.writeDataPoint(point),
  devices: devicesFromEnv(),
});
