export interface ParsedArgs {
  command?: string;
  flags: Record<string, string | boolean>;
}

export class FlagError extends Error {}

const BOOLEAN_FLAGS = new Set([
  "allow-in-tree-report", "baseline-on-failure", "changed", "checks", "curve", "enforce",
  "fail-fast", "fail-on-error", "fixed-order", "force", "force-analysis", "h", "help", "install",
  "internal-usage", "json", "measure-selected", "no-agent-hooks", "no-checks", "no-coverage",
  "no-hook", "no-log", "no-mcp", "no-queue", "no-rank", "no-reuse", "no-send", "no-skill",
  "open-issue", "quiet", "redact-paths", "shared-graph-cache", "skip-usage", "staged",
  "verification-workflow",
]);

function isBooleanFlag(key: string, command: string | undefined): boolean {
  // `red-builds --json <file>` takes a path, unlike every other command's on/off --json.
  if (key === "json" && command === "red-builds") return false;
  return BOOLEAN_FLAGS.has(key) || (key === "workflow" && command === "init") ||
    (key === "timings" && command === "outcomes");
}

/**
 * Parses `diffci <command> --flag value` arguments. Both `--name value` and `--name=value` set the
 * flag; a bare `--name` is `true`. `--paths` takes every value up to the next flag, and repeats add
 * to it; NUL separates the values because no path contains one.
 */
export function parseArgs(argv: readonly string[], tolerateInvalidInline = false): ParsedArgs {
  const args = argv.slice(2);
  const flags: Record<string, string | boolean> = {};
  let command: string | undefined;
  const inlineFlags: { key: string; value: string; order: number }[] = [];
  const lastOccurrence = new Map<string, number>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith("--")) {
      command ??= token;
      continue;
    }
    const equals = token.indexOf("=");
    const key = equals < 0 ? token.slice(2) : token.slice(2, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    if (inline === "") {
      if (!tolerateInvalidInline) throw new FlagError(`--${key} requires a value`);
      continue;
    }
    lastOccurrence.set(key, i);
    if (key === "paths") {
      const values: string[] = typeof flags.paths === "string" ? flags.paths.split("\0") : [];
      if (inline !== undefined) values.push(inline);
      while (args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) values.push(args[++i]!);
      flags.paths = values.length ? values.join("\0") : true;
      continue;
    }
    if (inline !== undefined) {
      inlineFlags.push({ key, value: inline, order: i });
      flags[key] = inline;
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  // Resolve command-specific options after finding the command, without changing which tokens the
  // parser consumed as values. Keep the familiar last-occurrence behavior.
  for (const { key, value, order } of inlineFlags) {
    if (!isBooleanFlag(key, command)) continue;
    if (value !== "true" && value !== "false") {
      if (!tolerateInvalidInline) throw new FlagError(
        `--${key} is an on/off flag; use --${key}, --${key}=true or --${key}=false`,
      );
      continue;
    }
    if (lastOccurrence.get(key) !== order) continue;
    if (value === "true") flags[key] = true;
    else delete flags[key];
  }
  return { command, flags };
}
