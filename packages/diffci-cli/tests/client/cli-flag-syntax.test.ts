import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "src", "client", "cli.ts");

function verify(args: string[]) {
  // An empty directory as the repository: a flag that is not read lets verify fail fast there.
  const repo = mkdtempSync(join(tmpdir(), "diffci-flag-syntax-"));
  try {
    return spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--repo", repo, "--no-log", ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1" } });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

it("exits 2 for malformed inline flags", () => {
  for (const flag of ["--timeout-ms=", "--changed=yes"]) {
    const result = verify([flag]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /requires a value|is an on\/off flag/);
  }
});

it("keeps observe advisory unless fail-on-error is on", () => {
  for (const [flags, status] of [
    [[], 0],
    [["--fail-on-error"], 1],
    [["--fail-on-error=true"], 1],
    [["--fail-on-error", "--fail-on-error=false"], 0],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", "tsx", CLI, "observe", "--changed=yes", ...flags], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1" },
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, /DiffCI observer failed: --changed/);
  }
});
