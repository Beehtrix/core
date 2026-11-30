import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { preferencePath, type TelemetryMode } from "./telemetry.js";

/** Interactive runs only; CI, agents and machine-readable output never see it. At most once a week. */
const INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
type Flags = Record<string, string | boolean>;

function stampPath(env: NodeJS.ProcessEnv): string {
  return join(dirname(preferencePath(env)), "feedback-prompt.json");
}

export function shouldShowFeedbackPrompt(flags: Flags, env: NodeJS.ProcessEnv, interactive: boolean, now = Date.now()): boolean {
  if (!interactive || flags.json === true || flags.quiet === true) return false;
  if (env.CI || env.GITHUB_ACTIONS || env.DIFFCI_MCP === "1" || env.DIFFCI_NO_FEEDBACK_PROMPT === "1") return false;
  try {
    const last = (JSON.parse(readFileSync(stampPath(env), "utf8")) as { shownAt?: number }).shownAt;
    if (typeof last === "number" && now - last < INTERVAL_MS) return false;
  } catch { /* Never shown, or unreadable: show it. */ }
  return true;
}

export function formatFeedbackPrompt(telemetry: TelemetryMode): string {
  const lines = [
    "",
    "Using DiffCI on a real repository? We read every reply:",
    "  star the engine:     https://github.com/DiffCI/core (helps others find it)",
    "  tell us how it went: https://github.com/DiffCI/core/discussions",
    "  volunteer a pilot:   https://diffci.com/#pilot",
  ];
  if (telemetry === "repo") lines.push("  run counts include this repository name; diffci telemetry --mode count-only drops it");
  lines.push("Shown at most weekly; DIFFCI_NO_FEEDBACK_PROMPT=1 hides it.");
  return lines.join("\n");
}

function starStampPath(env: NodeJS.ProcessEnv): string {
  return join(dirname(preferencePath(env)), "star-prompt.json");
}

/** Once per machine, after the first passing interactive verify; the same gates as the weekly prompt. */
export function shouldShowStarPrompt(flags: Flags, env: NodeJS.ProcessEnv, interactive: boolean): boolean {
  if (!interactive || flags.json === true || flags.quiet === true) return false;
  if (env.CI || env.GITHUB_ACTIONS || env.DIFFCI_MCP === "1" || env.DIFFCI_NO_FEEDBACK_PROMPT === "1") return false;
  return !existsSync(starStampPath(env));
}

export function formatStarPrompt(): string {
  return [
    "",
    "If DiffCI caught something or saved a CI run, a star helps other developers find it:",
    "  https://github.com/DiffCI/core",
    "Shown once; DIFFCI_NO_FEEDBACK_PROMPT=1 hides it.",
  ].join("\n");
}

export function markStarPromptShown(env: NodeJS.ProcessEnv, now = Date.now()): void {
  try {
    const path = starStampPath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ shownAt: now })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* A read-only home only means the prompt may repeat. */ }
}

export function markFeedbackPromptShown(env: NodeJS.ProcessEnv, now = Date.now()): void {
  try {
    const path = stampPath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ shownAt: now })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* A read-only home only means the prompt may repeat. */ }
}
