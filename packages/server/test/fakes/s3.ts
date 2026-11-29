import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { MAX_IDENTITIES_BYTES, signV4 } from "@tide-ota/protocol";

import type { Behaviour, FakeEvent } from "../shared/fake-s3.ts";
import { BEHAVIOURS, FAKE_S3, STALL_BODY } from "../shared/fake-s3.ts";

export { FAKE_S3, WRONG_SECRET } from "../shared/fake-s3.ts";

/** Keys per ListObjectsV2 page, so a handful of keys already needs several pages. */
const LIST_PAGE = 3;

/** Every request fails this way: a dropped socket, a redirect, or an error document. */
type Failure = "drop" | "redirect" | { readonly status: number; readonly code: string };
/** What goes wrong with the next listing's second page. */
type ListFault =
  | "malformed"
  | "missing-field"
  | "common-prefixes"
  | "repeat-token"
  | "no-size" // Its entries carry no Size.
  | "bad-name" // Its first entry's Key is %FF, which does not decode as UTF-8.
  | "repeat-key"; // It starts with the first page's last key again.

export interface FakeS3 {
  readonly endpoint: string;
  readonly objects: Map<string, Uint8Array>;
  /** Every request that reached the fake, including one refused for its signature. */
  readonly requests: number;
  /** Every continuation token a listing sent, in order. */
  readonly tokens: readonly string[];
  /** Every PUT key that reached handling, in order, refused preconditions included. */
  readonly puts: string[];
  /** Every DELETE key that reached handling, in order. */
  readonly deletes: string[];
  /** Returns the ETag the fake serves for `key`; tags count up and are never derived from the bytes, unless `contentEtags`. */
  etag(key: string): string | undefined;
  /** From now on, every ETag is the quoted MD5 hex of the bytes, as S3 and R2 give a single-part PUT. */
  contentEtags(): void;
  behave(key: string, behaviour: Behaviour): void;
  failAll(failure: Failure | undefined): void;
  listFault(fault: ListFault | undefined): void;
  /** Keys per page from now on, up to the request's max-keys; undefined restores `LIST_PAGE`. */
  listPage(size: number | undefined): void;
  setNow(ms: number | undefined): void;
  /** Listings report `text` as `key`'s Size, so a huge size needs no body. */
  listSize(key: string, text: string): void;
  /** Calls `fn` once, after the next listing of `prefix` has built its last page. */
  onList(prefix: string, fn: () => void): void;
  /** Restores everything a test can set: objects, records, behaviours other than `script/`, faults and hooks. */
  reset(): void;
  /** The next PUT to `key` finds `bytes` stored first, as another writer's would be. */
  raceOnPut(key: string, bytes: Uint8Array): void;
  /** The next PUT to `key`, or under it when it ends in `/`, commits, then its connection drops before any response. */
  dropAfterPut(key: string): void;
  /**
   * The next PUT to `key`, or under it when it ends in `/`, drops its connection before it commits; `landHeld(key)`
   * commits it later, with its own preconditions as of then, and returns whether it stored.
   */
  holdPut(key: string): void;
  landHeld(key: string): boolean;
  /** Calls `fn` when the next PUT to `key` reaches handling. */
  onPut(key: string, fn: () => void): void;
  /** Calls `fn` once the next GET of `key` has been answered. */
  onGet(key: string, fn: () => void): void;
  arrived(key: string): Promise<void>;
  flushed(key: string): Promise<void>;
  abandoned(key: string): Promise<void>;
  close(): Promise<void>;
}

const NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";

/**
 * Starts a fake of S3's GetObject, PutObject (with If-None-Match and If-Match), DeleteObject and ListObjectsV2 on a
 * free port. GET behaviours are set per key at run time, in process or through the control API under `/_fake/`,
 * which needs no signature.
 */
export async function startFakeS3(): Promise<FakeS3> {
  const objects = new Objects();
  // Content-Type and Cache-Control from each PUT, served on GET as a bucket's public domain would.
  const headersOf = new WeakMap<Uint8Array, Record<string, string>>();
  const puts: string[] = [];
  const deletes: string[] = [];
  const sizes = new Map<string, string>();
  const listHooks = new Map<string, () => void>();
  const races = new Map<string, Uint8Array>();
  const drops = new Set<string>();
  const holds = new Map<string, (() => boolean) | undefined>(); // A held PUT's commit, once it has arrived.
  const putHooks = new Map<string, () => void>();
  const getHooks = new Map<string, () => void>();
  // Keyed by the stored array, so an object a test sets directly gets a fresh tag.
  const etags = new WeakMap<Uint8Array, string>();
  let etagCount = 0;
  let md5Etags = false;
  const etagOf = (bytes: Uint8Array) => {
    if (md5Etags) return `"${createHash("md5").update(bytes).digest("hex")}"`;
    let tag = etags.get(bytes);
    if (tag === undefined) etags.set(bytes, (tag = `"fake-${++etagCount}!~/"`));
    return tag;
  };
  const scripted = () => new Map<string, Behaviour>(BEHAVIOURS.map((b) => [`script/${b}`, b]));
  let behaviours = scripted();
  const issued = new Map<string, string>(); // continuation token -> last key of its page
  const tokens: string[] = [];
  let requests = 0;
  let failure: Failure | undefined;
  let fault: ListFault | undefined;
  let pageSize = LIST_PAGE;
  let sorted: { readonly version: number; readonly keys: readonly string[] } | undefined;
  const sortedKeys = () => {
    if (sorted?.version !== objects.version) {
      sorted = { version: objects.version, keys: [...objects.keys()].sort(byteOrder) };
    }
    return sorted.keys;
  };
  let now: number | undefined;
  const events = new Map<string, PromiseWithResolvers<void>>();
  const event = (name: FakeEvent, key: string) => {
    let e = events.get(`${name} ${key}`);
    if (e === undefined) events.set(`${name} ${key}`, (e = Promise.withResolvers<void>()));
    return e;
  };

  const releases = new Map<string, PromiseWithResolvers<void>>();
  const released = (key: string) => {
    let r = releases.get(key);
    if (r === undefined) releases.set(key, (r = Promise.withResolvers<void>()));
    return r;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? ""}`);
      const control =
        /^\/_fake\/(script|release|event\/(arrived|flushed|abandoned))\/([^/]+)$/.exec(
          url.pathname,
        );
      if (control !== null) {
        const key = decodeURIComponent(control[3] ?? "");
        if (control[2] !== undefined) await event(control[2] as FakeEvent, key).promise;
        else if (control[1] === "release") released(key).resolve();
        else {
          let behaviour = "";
          for await (const chunk of req) behaviour += String(chunk);
          behaviours.set(key, behaviour as Behaviour);
        }
        return res.writeHead(204).end();
      }
      requests++;
      if (now !== undefined) res.setHeader("date", new Date(now).toUTCString());
      if (failure === "drop") return req.socket.destroy();
      if (failure === "redirect") {
        return res.writeHead(301, { location: `/${FAKE_S3.bucket}/assets/elsewhere` }).end();
      }
      if (failure !== undefined) return s3Error(res, failure.status, failure.code, true);

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = new Uint8Array(Buffer.concat(chunks));
      // As S3 does, a literal + in the path is a space.
      const [bucket = "", ...rest] = url.pathname
        .slice(1)
        .split("/")
        .map((s) => decodeURIComponent(s.replaceAll("+", " ")));
      const key = rest.join("/");
      if (!(await signedCorrectly(req.method ?? "", url, req.headers))) {
        return s3Error(res, 403, "SignatureDoesNotMatch");
      }
      if (createHash("sha256").update(body).digest("hex") !== req.headers["x-amz-content-sha256"]) {
        return s3Error(res, 400, "XAmzContentSHA256Mismatch");
      }
      event("arrived", key).resolve();
      res.on("close", () => {
        if (!res.writableFinished) event("abandoned", key).resolve();
      });
      if (bucket !== FAKE_S3.bucket) return s3Error(res, 404, "NoSuchBucket");

      if (rest.length === 0 && req.method === "GET") return list(url.searchParams, res);
      if (req.method === "PUT") {
        puts.push(key);
        const hook = putHooks.get(key);
        putHooks.delete(key);
        hook?.();
        const raced = races.get(key);
        if (raced !== undefined) {
          races.delete(key);
          objects.set(key, raced);
        }
        const under = (pattern: string) =>
          pattern === key || (pattern.endsWith("/") && key.startsWith(pattern));
        const held = [...holds].find(([h, commit]) => commit === undefined && under(h));
        if (held !== undefined) {
          holds.set(held[0], () => put(key, body, req.headers) === undefined);
          return req.socket.destroy();
        }
        const refused = put(key, body, req.headers);
        if (refused !== undefined) return s3Error(res, refused.status, refused.code);
        const dropped = [...drops].find(under);
        if (dropped !== undefined && drops.delete(dropped)) return req.socket.destroy();
        return res.writeHead(200, { etag: etagOf(body) }).end();
      }
      if (req.method === "DELETE") {
        deletes.push(key);
        objects.delete(key);
        return res.writeHead(204).end();
      }
      if (req.method !== "GET") return s3Error(res, 405, "MethodNotAllowed");
      get(key, res, acceptsGzip(req.headers["accept-encoding"]));
      const hook = getHooks.get(key);
      getHooks.delete(key);
      hook?.();
    })();
  });

  /** Commits a PUT unless its preconditions fail against what is stored now; returns the refusal. */
  function put(
    key: string,
    body: Uint8Array,
    headers: IncomingHttpHeaders,
  ): { status: number; code: string } | undefined {
    const existing = objects.get(key);
    const ifNoneMatch = headers["if-none-match"];
    const ifMatch = headers["if-match"];
    if (ifNoneMatch !== undefined && ifNoneMatch !== "*") {
      return { status: 501, code: "NotImplemented" };
    }
    if (ifNoneMatch !== undefined && existing !== undefined) {
      return { status: 412, code: "PreconditionFailed" };
    }
    if (ifMatch !== undefined) {
      if (existing === undefined) return { status: 404, code: "NoSuchKey" }; // As AWS answers.
      if (etagOf(existing) !== ifMatch) return { status: 412, code: "PreconditionFailed" };
    }
    objects.set(key, body);
    headersOf.set(
      body,
      Object.fromEntries(
        ["content-type", "cache-control"].flatMap((h) =>
          headers[h] === undefined ? [] : [[h, String(headers[h])]],
        ),
      ),
    );
    return undefined;
  }

  /** Serves `key`; a stored object is gzipped on the fly when the request accepts gzip, as R2 does. */
  function get(key: string, res: ServerResponse, gzip: boolean): void {
    const stored = objects.get(key);
    switch (behaviours.get(key)) {
      case "internal-error":
        return s3Error(res, 500, "InternalError");
      case "access-denied":
        return s3Error(res, 403, "AccessDenied");
      case "html-404":
        return void res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not Found</h1>");
      case "redirect":
        return void res.writeHead(301, { location: `/${FAKE_S3.bucket}/assets/elsewhere` }).end();
      case "truncated-404": {
        const doc = errorDocument("NoSuchKey");
        res.writeHead(404, { "content-type": "application/xml", "content-length": doc.length });
        return void res.write(doc.slice(0, doc.indexOf("</Code>") + 7), () => res.destroy());
      }
      case "nested-404":
        return void res
          .writeHead(404)
          .end("<Error><Detail><Code>NoSuchKey</Code></Detail></Error>");
      case "duplicate-404":
        return void res
          .writeHead(404)
          .end("<Error><Code>NoSuchKey</Code><Code>NoSuchKey</Code></Error>");
      case "gzip": {
        const gz = gzipSync(new Uint8Array(65536).map((_, i) => (i * 7919) % 251));
        res.writeHead(200, {
          "content-encoding": "gzip",
          "content-length": gz.length,
          etag: '"gz"',
        });
        return void res.write(gz.subarray(0, gz.length >> 1));
      }
      case "encoding-access-key":
      case "encoding-secret": {
        const encoding =
          behaviours.get(key) === "encoding-secret" ? FAKE_S3.secretAccessKey : FAKE_S3.accessKeyId;
        return void res
          .writeHead(200, { "content-encoding": encoding, "content-length": 1, etag: '"e"' })
          .end("x");
      }
      case "length-secret":
        // Written raw: Node's server would refuse a non-numeric Content-Length.
        res.socket?.end(
          `HTTP/1.1 200 OK\r\nETag: "l"\r\nContent-Length: ${FAKE_S3.secretAccessKey}\r\n\r\n`,
        );
        return;
      case "no-etag":
        return void res.writeHead(200, { "content-length": stored?.length ?? 0 }).end(stored);
      case "no-length":
        res.writeHead(200);
        return void res.write("one chunk");
      case "hang":
        return;
      case "stall":
        res.writeHead(500, { "content-type": "application/xml" });
        res.flushHeaders();
        return event("flushed", key).resolve();
      case "stall-body":
        res.writeHead(200, { "content-length": STALL_BODY.size, etag: '"stall"' });
        return void res.write(new Uint8Array(STALL_BODY.sent), () =>
          event("flushed", key).resolve(),
        );
      case "pause-body": {
        const body = stored ?? new Uint8Array();
        const half = body.length >> 1;
        res.writeHead(200, { "content-length": body.length, etag: '"pause"' });
        res.write(body.subarray(0, half), () => event("flushed", key).resolve());
        return void released(key).promise.then(() => res.end(body.subarray(half)));
      }
      case "oversize":
        res.writeHead(200, { "content-length": MAX_IDENTITIES_BYTES + 1, etag: '"big"' });
        res.flushHeaders();
        return event("flushed", key).resolve();
      case undefined:
        break;
    }
    if (stored === undefined) return s3Error(res, 404, "NoSuchKey");
    const body = gzip ? gzipSync(stored) : stored;
    res
      .writeHead(200, {
        ...headersOf.get(stored),
        ...(gzip ? { "content-encoding": "gzip" } : {}),
        "content-length": body.length,
        etag: etagOf(stored),
      })
      .end(body);
  }

  function list(params: URLSearchParams, res: ServerResponse): void {
    if (params.get("list-type") !== "2") return s3Error(res, 400, "InvalidArgument");
    const prefix = params.get("prefix") ?? "";
    const maxKeys = Number(params.get("max-keys") ?? 1000);
    const token = params.get("continuation-token");
    let after: string | undefined;
    if (token !== null) {
      tokens.push(token);
      after = issued.get(token);
      if (after === undefined) return s3Error(res, 400, "InvalidArgument");
    }
    // A prefix's keys are contiguous in byte order.
    const keys = sortedKeys();
    const start = Math.max(
      bound(keys, prefix, true),
      after === undefined ? 0 : bound(keys, after, false),
    );
    const size = Math.min(pageSize, maxKeys);
    const run = keys.slice(start, start + size + 1).filter((k) => k.startsWith(prefix));
    const page = run.slice(0, size);
    const truncated = run.length > size;
    if (!truncated) {
      listHooks.get(prefix)?.();
      listHooks.delete(prefix);
    }
    let next = "";
    if (truncated) {
      next = `t${issued.size}+/=`; // A token holding +, / and = must be sent back byte for byte.
      issued.set(next, page.at(-1) ?? "");
    }
    const pageFault = token === null ? undefined : fault;
    if (pageFault === "repeat-key" && after !== undefined) page.unshift(after);
    if (pageFault === "repeat-token" && token !== null) next = token;
    const isTruncated =
      pageFault === "missing-field"
        ? ""
        : `<IsTruncated>${truncated || pageFault === "repeat-token"}</IsTruncated>`;
    const xml = [
      `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="${NAMESPACE}">`,
      `<Name>${FAKE_S3.bucket}</Name>`,
      prefix === "" ? "<Prefix/>" : `<Prefix>${urlEncode(prefix)}</Prefix>`,
      `<KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>`,
      "<EncodingType>url</EncodingType>",
      pageFault === "malformed" ? isTruncated.replace("</IsTruncated>", "") : isTruncated,
      token === null ? "" : `<ContinuationToken>${token}</ContinuationToken>`,
      next === "" ? "" : `<NextContinuationToken>${next}</NextContinuationToken>`,
      ...page.map((k, i) => {
        const bytes = objects.get(k) ?? new Uint8Array();
        const etag = etagOf(bytes).replaceAll('"', "&quot;");
        const name = pageFault === "bad-name" && i === 0 ? "%FF" : urlEncode(k);
        const size = pageFault === "no-size" ? "" : `<Size>${sizes.get(k) ?? bytes.length}</Size>`;
        return `<Contents><Key>${name}</Key><ETag>${etag}</ETag>${size}</Contents>`;
      }),
      pageFault === "common-prefixes"
        ? "<CommonPrefixes><Prefix>x%2F</Prefix></CommonPrefixes>"
        : "",
      "</ListBucketResult>",
    ].join("");
    res.writeHead(200, { "content-type": "application/xml" }).end(xml);
  }

  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects,
    get requests() {
      return requests;
    },
    tokens,
    puts,
    deletes,
    etag: (key) => {
      const stored = objects.get(key);
      return stored === undefined ? undefined : etagOf(stored);
    },
    contentEtags: () => {
      md5Etags = true;
    },
    behave: (key, behaviour) => {
      behaviours.set(key, behaviour);
    },
    failAll: (f) => {
      failure = f;
    },
    listFault: (f) => {
      fault = f;
    },
    listPage: (size) => {
      pageSize = size ?? LIST_PAGE;
    },
    setNow: (ms) => {
      now = ms;
    },
    listSize: (key, text) => {
      sizes.set(key, text);
    },
    onList: (prefix, fn) => {
      listHooks.set(prefix, fn);
    },
    reset: () => {
      objects.clear();
      puts.length = 0;
      deletes.length = 0;
      behaviours = scripted();
      failure = undefined;
      fault = undefined;
      pageSize = LIST_PAGE;
      now = undefined;
      sizes.clear();
      listHooks.clear();
      races.clear();
      drops.clear();
      holds.clear();
      putHooks.clear();
      getHooks.clear();
      md5Etags = false;
    },
    raceOnPut: (key, bytes) => {
      races.set(key, bytes);
    },
    dropAfterPut: (key) => {
      drops.add(key);
    },
    holdPut: (key) => {
      holds.set(key, undefined);
    },
    landHeld: (key) => {
      const commit = holds.get(key);
      if (commit === undefined) throw new Error(`no PUT to ${key} is held`);
      holds.delete(key);
      return commit();
    },
    onPut: (key, fn) => {
      putHooks.set(key, fn);
    },
    onGet: (key, fn) => {
      getHooks.set(key, fn);
    },
    arrived: (key) => event("arrived", key).promise,
    flushed: (key) => event("flushed", key).promise,
    abandoned: (key) => event("abandoned", key).promise,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Whether an Accept-Encoding value allows gzip: named, or covered by `*`, with a nonzero q. */
function acceptsGzip(value: string | undefined): boolean {
  return (value ?? "").split(",").some((coding) => {
    const [name = "", ...params] = coding.split(";").map((p) => p.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    return (name === "gzip" || name === "*") && (q === undefined || Number(q.slice(2)) > 0);
  });
}

/** Checks the declared SignedHeaders, then recomputes the signature over the path, query and those headers. */
async function signedCorrectly(
  method: string,
  url: URL,
  received: IncomingHttpHeaders,
): Promise<boolean> {
  const auth =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,SignedHeaders=([^,]+),Signature=[0-9a-f]{64}$/.exec(
      String(received.authorization),
    );
  // Every header that changes what the request does must be signed.
  const required = [
    "cache-control",
    "content-type",
    "host",
    "if-match",
    "if-none-match",
    "x-amz-content-sha256",
    "x-amz-date",
  ];
  const signedHeaders = required.filter((h) => received[h] !== undefined).join(";");
  if (
    auth?.[1] !== FAKE_S3.accessKeyId ||
    auth[3] !== FAKE_S3.region ||
    auth[4] !== signedHeaders
  ) {
    return false;
  }
  const headers = Object.fromEntries(signedHeaders.split(";").map((h) => [h, String(received[h])]));
  try {
    const expected = await signV4({ method, url, headers }, { ...FAKE_S3, service: "s3" });
    return expected === received.authorization;
  } catch {
    return false; // A malformed escape in the query or path.
  }
}

/** ListObjectsV2's `encoding-type=url`: a space is +, and + is %2B. */
const urlEncode = (s: string) => encodeURIComponent(s).replaceAll("%20", "+");

const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Returns the index of the first of the sorted `keys` after `key`, or at it when `inclusive`. */
function bound(keys: readonly string[], key: string, inclusive: boolean): number {
  let [lo, hi] = [0, keys.length];
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const c = byteOrder(keys[mid] ?? "", key);
    if (c < 0 || (c === 0 && !inclusive)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The stored objects, counting changes so a listing sorts the keys once per change, not once per page. */
class Objects extends Map<string, Uint8Array> {
  version = 0;
  override set(key: string, value: Uint8Array): this {
    this.version++;
    return super.set(key, value);
  }
  override delete(key: string): boolean {
    this.version++;
    return super.delete(key);
  }
  override clear(): void {
    this.version++;
    super.clear();
  }
}

function errorDocument(code: string, leak = false): string {
  // A provider's Message is free text; `leak` puts both credentials in it, which no error may repeat.
  const message = leak ? `${FAKE_S3.accessKeyId} ${FAKE_S3.secretAccessKey}` : "fake";
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message}</Message></Error>`;
}

function s3Error(res: ServerResponse, status: number, code: string, leak = false): void {
  res.writeHead(status, { "content-type": "application/xml" }).end(errorDocument(code, leak));
}
