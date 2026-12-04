import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import type { JsonObject } from "@tide-ota/protocol";
import { replyKey } from "@tide-ota/protocol";

import type { Runner } from "./hermes-delta.ts";
import type { Env } from "./keys.ts";
import type { ExportedPlatform, ProjectExport } from "./publish-export.ts";
import type { Platform } from "./publish-record.ts";
import type { PublishOptions } from "./publish.ts";
import {
  OVERRIDE_VARIABLE,
  appHermesc,
  checkDelta,
  deltaWrapper,
  readBase,
} from "./hermes-delta.ts";
import {
  KeyError,
  isObject,
  member,
  readSmallFile,
  signingMetadata,
  validCertificate,
  validRoot,
} from "./keys.ts";
import {
  CHAIN_FLAG,
  EXPORT_FILE,
  EXPORT_LIMIT,
  encodeProjectExport,
  readExport,
  readRegular,
} from "./publish-export.ts";
import { PublishError, platformsOf } from "./publish-record.ts";
import { parsed, report } from "./publish.ts";

export const EXPORT_USAGE =
  "usage: tide export --out <dir> [--platform ios|android]... [--runtime-version <version>] [--project-root <dir>] [--pass-env <name>]... [--base-bytecode <platform>=<file>] [--source-maps <dir>]";
const STDOUT_LIMIT = 16 * 1024 * 1024;
// What every child sees from the caller: locale, paths and CI flags, and what Expo inlines into the public bundle.
const INHERITED = /^(?:PATH|HOME|TMPDIR|LANG|LANGUAGE|TZ|CI|LC_[A-Z]+|EXPO_PUBLIC_\w+)$/;
const NAME = /^[A-Za-z_]\w*$/;
// Tide's own, cloud and CI credentials; the export holds none, so project code is never given them.
const SECRET = /^(?:TIDE|AWS|ACTIONS)_/i;

/**
 * Exports the app for `tide publish --from`: the public config, each platform's runtime, the certificate and
 * `keyid`, and the files `metadata.json` names. Reads no credential. Exit 0, or 2 on any refusal or tool failure.
 */
export async function exportProject(
  args: readonly string[],
  env: Env,
  options: PublishOptions,
): Promise<0 | 2> {
  try {
    await run(args, env, options);
    return 0;
  } catch (e) {
    return report(e, options, 2);
  }
}

async function run(
  args: readonly string[],
  env: Env,
  { out: print, now = Date.now, cwd = process.cwd() }: PublishOptions,
) {
  const { out, maps, platforms, runtimeVersion, projectRoot, passEnv, base } = parse(args, cwd);
  const childEnv = environment(env, passEnv);
  const runner: Runner = (command, path, args, dir, stdout) =>
    runChild(command, path, args, dir, childEnv, stdout);
  // Before any Expo tool runs, so a missing compiler or a base it cannot read leaves no trace.
  const compiler = base === undefined ? undefined : await appHermesc(projectRoot, base, runner);

  const config = await expoJson(projectRoot, childEnv, ["config", "--json"], "expo");
  const updates = member(config, "updates");
  const metadata = signingMetadata(
    member(updates, "codeSigningMetadata"),
    "app config updates.codeSigningMetadata",
  );
  // A config plugin also writes it into the native opt-in.
  const chain = member(updates, CHAIN_FLAG);
  if (chain !== undefined && typeof chain !== "boolean") {
    throw new KeyError(`app config updates.${CHAIN_FLAG} must be true or false`);
  }
  const certificate = await appCertificate(
    projectRoot,
    member(updates, "codeSigningCertificate"),
    chain === true,
    now(),
  );
  const expoClient = await expoJson(
    projectRoot,
    childEnv,
    ["config", "--type", "public", "--json"],
    "expo",
  );
  if (!isObject(expoClient)) {
    throw new PublishError("expo config --type public did not print an object");
  }
  const runtimes: Partial<Record<Platform, { runtimeVersion: string }>> = {};
  for (const platform of platforms) {
    const runtime =
      runtimeVersion ??
      member(
        await expoJson(
          projectRoot,
          childEnv,
          ["runtimeversion:resolve", "--platform", platform],
          "expo-updates",
        ),
        "runtimeVersion",
      );
    if (runtime === null || runtime === undefined) {
      throw new PublishError(
        `no ${platform} runtime version: set runtimeVersion or pass --runtime-version`,
      );
    }
    if (typeof runtime !== "string") {
      throw new PublishError(`the ${platform} runtime version is not a string`);
    }
    replyKey("main", runtime, platform);
    runtimes[platform] = { runtimeVersion: runtime };
  }
  const value: ProjectExport = {
    certificate,
    codeSigningMetadata: metadata,
    ...(chain === true && { [CHAIN_FLAG]: chain }),
    expoClient: expoClient as JsonObject,
    platforms: runtimes,
  };
  const envelope = encodeProjectExport(value);
  if (envelope.length > EXPORT_LIMIT) {
    throw new PublishError(`${EXPORT_FILE} would be over ${EXPORT_LIMIT} bytes`);
  }

  newDirectory(out, "--out");
  if (maps !== undefined) {
    newDirectory(maps, "--source-maps");
    // By identity, not spelling: a symlink, case fold or firmlink can name --out another way.
    const { dev, ino } = statSync(out, { bigint: true });
    for (let dir = realpathSync.native(maps); dir !== dirname(dir); dir = dirname(dir)) {
      const at = statSync(dir, { bigint: true });
      if (at.dev === dev && at.ino === ino) {
        throw new PublishError("--source-maps must be outside --out");
      }
    }
  }
  const staging = mkdtempSync(join(tmpdir(), "tide-export-"));
  const wrapper = compiler === undefined ? undefined : deltaWrapper(compiler);
  try {
    const selected = platforms.flatMap((p) => ["--platform", p]);
    // Always, so --source-maps changes no published byte: hermesc moves debug info into the map.
    await runTool(
      projectRoot,
      wrapper === undefined ? childEnv : { ...childEnv, [OVERRIDE_VARIABLE]: wrapper.override },
      "expo",
      ["export", "--output-dir", staging, "--source-maps", ...selected],
    );
    const exported = await readExport(
      staging,
      platforms.map((platform) => ({ platform })),
    );
    if (wrapper !== undefined) checkDelta(exported.platforms, wrapper);
    // Only what metadata.json names: Expo also copies the project's public/ folder into its output.
    for (const [path, bytes] of exported.files) write(join(out, "dist", path), bytes);
    if (maps !== undefined) writeMaps(maps, staging, exported.platforms);
  } finally {
    for (const dir of [staging, wrapper?.scratch]) {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  }
  // Written last, under its name only once complete, so a partial export is never read as one.
  const temporary = join(out, `.${EXPORT_FILE}.partial`);
  write(temporary, envelope);
  renameSync(temporary, join(out, EXPORT_FILE));
  for (const platform of platforms) print(`${platform} ${runtimes[platform]?.runtimeVersion}`);
}

function parse(args: readonly string[], cwd: string) {
  const { values } = parsed(EXPORT_USAGE, () =>
    parseArgs({
      args: [...args],
      options: {
        out: { type: "string" },
        platform: { type: "string", multiple: true },
        "runtime-version": { type: "string" },
        "project-root": { type: "string" },
        "pass-env": { type: "string", multiple: true },
        "base-bytecode": { type: "string", multiple: true },
        "source-maps": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }),
  );
  if (values.out === undefined) throw new PublishError(`--out is required; ${EXPORT_USAGE}`);
  const runtimeVersion = values["runtime-version"];
  if (runtimeVersion !== undefined) replyKey("main", runtimeVersion, "ios");
  const passEnv = values["pass-env"] ?? [];
  for (const name of passEnv) {
    if (!NAME.test(name)) throw new PublishError("--pass-env must name an environment variable");
    if (SECRET.test(name)) {
      throw new PublishError(
        "--pass-env cannot pass TIDE_, AWS_ or ACTIONS_ variables to project code",
      );
    }
  }
  const platforms = platformsOf(values.platform);
  return {
    // All against the caller's directory, before any child runs elsewhere.
    out: resolve(cwd, values.out),
    maps: values["source-maps"] === undefined ? undefined : resolve(cwd, values["source-maps"]),
    projectRoot: resolve(cwd, values["project-root"] ?? "."),
    platforms,
    runtimeVersion,
    passEnv,
    base: readBase(values["base-bytecode"] ?? [], platforms, passEnv, cwd),
  };
}

/**
 * Returns the environment every child gets: the inherited allowlist, each `--pass-env` name, no dotenv files, and
 * the production mode `expo export` forces, so config, runtime and bundle are evaluated alike.
 */
function environment(env: Env, passEnv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (INHERITED.test(name) || passEnv.includes(name))) out[name] = value;
  }
  out.EXPO_NO_DOTENV = "1";
  out.NODE_ENV = "production";
  // As Expo's own setNodeEnv; the runtime resolver sets none, so it gets the same value explicitly.
  out.BABEL_ENV =
    env.BABEL_ENV === undefined || env.BABEL_ENV === "" ? "production" : env.BABEL_ENV;
  return out;
}

/**
 * Returns the app's certificate PEM, checked at epoch milliseconds `now` against the code-signing profile, or in
 * chain mode as the root: Tide always serves a chain there, and a chain longer than one needs a CA root.
 */
async function appCertificate(
  projectRoot: string,
  path: unknown,
  chain: boolean,
  now: number,
): Promise<string> {
  if (typeof path !== "string" || path === "") {
    throw new KeyError(
      "app config has no updates.codeSigningCertificate: Tide publishes only signed updates",
    );
  }
  // Invalid UTF-8 decodes to U+FFFD, which the certificate's PEM pattern refuses.
  const pem = readSmallFile(join(projectRoot, path))?.toString("utf8");
  if (pem === undefined) {
    throw new KeyError("updates.codeSigningCertificate is unreadable or over 64 KiB");
  }
  // One CERTIFICATE block and whitespace only, so the export can carry nothing else from the file.
  await (chain ? validRoot : validCertificate)(pem, "updates.codeSigningCertificate", now);
  return pem;
}

/** Writes each launch bundle beside its map, as Expo lays them out; never in --out, as maps hold the app's source. */
function writeMaps(
  maps: string,
  staging: string,
  platforms: readonly (ExportedPlatform & { platform: Platform })[],
): void {
  for (const { platform, bundle, bundlePath } of platforms) {
    const map = readRegular(
      join(staging, `${bundlePath}.map`),
      Infinity,
      `the ${platform} source map`,
    );
    write(join(maps, bundlePath), bundle.bytes);
    write(join(maps, `${bundlePath}.map`), map);
  }
}

/** Creates the directory `path` that `flag` names, refusing one that exists. */
function newDirectory(path: string, flag: string): void {
  try {
    mkdirSync(path);
  } catch (e) {
    throw new PublishError(
      (e as NodeJS.ErrnoException).code === "EEXIST"
        ? `${flag} already exists: give a new directory`
        : `${flag} cannot be created`,
    );
  }
}

/** Writes a new file at `path`, creating its directories. */
function write(path: string, bytes: Uint8Array): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx" });
  } catch {
    throw new PublishError("the export directory cannot be written");
  }
}

/** Runs `tool` from the project's own dependencies and returns its stdout parsed as JSON. */
async function expoJson(
  projectRoot: string,
  env: Record<string, string>,
  args: readonly string[],
  tool: "expo" | "expo-updates",
): Promise<unknown> {
  const stdout = await runTool(projectRoot, env, tool, args, "pipe");
  try {
    return JSON.parse(stdout);
  } catch {
    throw new PublishError(`${tool} ${args[0] ?? ""} did not print JSON`);
  }
}

/** Returns the nearest `node_modules/.bin/<tool>` at or above the project root, as npm exec would. */
function toolPath(projectRoot: string, tool: string): string {
  for (let dir = projectRoot; ; dir = dirname(dir)) {
    const path = join(dir, "node_modules", ".bin", tool);
    if (statSync(path, { throwIfNoEntry: false })?.isFile() === true) return path;
    if (dirname(dir) === dir) {
      throw new PublishError(
        `${tool} is not installed in the project: add expo and expo-updates to its dependencies`,
      );
    }
  }
}

/** Runs `tool` from the project's own dependencies in the project root. */
function runTool(
  projectRoot: string,
  env: Record<string, string>,
  tool: string,
  args: readonly string[],
  stdout: "pipe" | "stderr" = "stderr",
): Promise<string> {
  const command = `${tool} ${args[0] ?? ""}`;
  return runChild(command, toolPath(projectRoot, tool), args, projectRoot, env, stdout);
}

/** Runs `path` with no shell; its stdout is returned, or with "stderr" passed through as progress. */
function runChild(
  command: string,
  path: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  stdout: "pipe" | "stderr",
): Promise<string> {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(path, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", stdout === "pipe" ? "pipe" : process.stderr, "inherit"],
    });
  } catch {
    return Promise.reject(new PublishError(`${command} could not be started`));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > STDOUT_LIMIT) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.once("error", () => {
      reject(new PublishError(`${command} could not be started`));
    });
    child.once("close", (code) => {
      if (size > STDOUT_LIMIT) reject(new PublishError(`${command} printed over 16 MiB`));
      else if (code !== 0) reject(new PublishError(`${command} failed with exit code ${code}`));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}
