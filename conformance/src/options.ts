import { parseArgs } from "node:util";

export const PLATFORMS = ["android", "ios"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** The expo-updates lines under test: the oldest with bsdiff support and the latest stable. */
export const EXPO_VERSIONS = {
  "55": "bsdiff opt-in via enableBsdiffPatchSupport; embedded-base patches from 55.0.31",
  "58": "bsdiff on by default; embedded-base patches from 58.0.1",
} as const;
export type ExpoVersion = keyof typeof EXPO_VERSIONS;

/**
 * The Xcode major a version's iOS app builds with, the newest found beside the default Xcode; others use the default.
 * CI runs these versions on a hosted macOS runner.
 */
export const IOS_XCODE: Partial<Record<ExpoVersion, number>> = {
  // iOS 27 enforces the UIScene lifecycle on Xcode 27 builds, and SDK 55's template lacks it.
  "55": 26,
};

/** Every scenario, in the order a run takes them. */
export const SCENARIOS = {
  embedded: "the build runs its embedded update and gets no update",
  full: "a first update downloads the full bundle",
  "patch-ota": "an update patches from the running OTA update",
  "corrupt-patch": "a tampered patch falls back to the full bundle",
  rollback: "a rollback directive returns to the embedded update",
  "patch-embedded": "an update patches from the embedded bundle",
  "patch-delta":
    "an update compiled against the embedded bundle patches from an OTA update and the embedded one",
  identities:
    "a chained build joins the bucket under its own keyid, root and runtime; each build takes only its own updates",
  "chain-patch": "the chained build patches from its running OTA update",
  "chain-rollback": "a rollback directive returns the chained build to its embedded update",
  "leaf-rotation": "the chained build, not rebuilt, takes an update a new leaf key signs",
} as const;
export type Scenario = keyof typeof SCENARIOS;

const list = (table: Readonly<Record<string, string>>) =>
  Object.entries(table)
    .map(([name, about]) => `  ${name.padEnd(16)}${about}`)
    .join("\n");

export const USAGE = `usage: pnpm conformance --platform <${PLATFORMS.join("|")}> [--expo <version>]... [--scenario <name>]...
                        [--avd <name>] [--simulator <name|udid>]

Runs stock expo-updates release apps against a local Tide. Every version and scenario runs unless named; each version
has a bucket of its own.

Android uses the running emulator (ANDROID_SERIAL picks one of several), or boots the AVD --avd names (the first
listed by default) read-only and shuts it down at the end. Apps it installs are removed. ANDROID_HOME must name the
Android SDK.

iOS uses the booted simulator, or the one --simulator names, and builds with Xcode and CocoaPods. A simulator it
boots (the first listed by default) is shut down at the end; apps it installs are removed. It never creates or erases
a simulator.

Platforms: ${PLATFORMS.join(", ")}

expo-updates versions (--expo):
${list(EXPO_VERSIONS)}

Scenarios (--scenario):
${list(SCENARIOS)}`;

export class UsageError extends Error {}

export interface Run {
  readonly platform: Platform;
  readonly versions: readonly ExpoVersion[];
  readonly scenarios: readonly Scenario[];
  readonly avd: string | undefined;
  readonly simulator: string | undefined;
}

/** Returns the run `args` ask for, or `help`; anything else is a `UsageError`. */
export function parseRun(args: readonly string[]): Run | "help" {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        platform: { type: "string", multiple: true },
        expo: { type: "string", multiple: true },
        scenario: { type: "string", multiple: true },
        avd: { type: "string" },
        simulator: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    throw new UsageError("unrecognised arguments");
  }
  if (values.help === true) return "help";
  const [platform, ...more] = values.platform ?? [];
  if (more.length > 0) throw new UsageError("give --platform once");
  if (!PLATFORMS.includes(platform as Platform)) {
    throw new UsageError(`--platform must be ${PLATFORMS.join(" or ")}`);
  }
  if (platform !== "android" && values.avd !== undefined) {
    throw new UsageError("--avd is for --platform android");
  }
  if (platform !== "ios" && values.simulator !== undefined) {
    throw new UsageError("--simulator is for --platform ios");
  }
  return {
    platform: platform as Platform,
    versions: pick(EXPO_VERSIONS, values.expo, "--expo"),
    scenarios: pick(SCENARIOS, values.scenario, "--scenario"),
    avd: values.avd,
    simulator: values.simulator,
  };
}

/** Returns the named keys of `table` in table order, or all of them when none is named. */
function pick<K extends string>(
  table: Readonly<Record<K, unknown>>,
  named: readonly string[] | undefined,
  flag: string,
): K[] {
  const keys = Object.keys(table) as K[];
  for (const name of named ?? []) {
    if (!Object.hasOwn(table, name))
      throw new UsageError(`${flag} must be one of ${keys.join(", ")}`);
  }
  return named === undefined ? keys : keys.filter((k) => named.includes(k));
}
