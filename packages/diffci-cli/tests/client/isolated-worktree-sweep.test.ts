import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";

import { prePushHook } from "../../src/client/hook.js";
import { abandonedTemporary, createIsolatedWorktree, sweepAbandonedWorktrees, UNOWNED_STALE_MS } from "../../src/client/isolated-worktree.js";

/**
 * Temporary worktrees left by runs killed outright (2026-11-29): DentalPresence's temporary folder held 17
 * `diffci-scoped-` and `diffci-push-` directories, 6 still registered with their node_modules junctions,
 * because a Windows process-tree kill runs neither `finally` nor a signal handler.
 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function write(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

/** A process id that has just exited, as a killed run's would be. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.ok(child.pid);
  return child.pid;
}

function repository(root: string): string {
  const dir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
  write(dir, "src/a.js", "export const a = 1;\n");
  write(dir, ".gitignore", "node_modules/\n");
  write(dir, "node_modules/dep/index.js", "module.exports = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

describe("temporary worktrees abandoned by a killed run", () => {
  it("are removed by the next run, links first, without touching the linked dependencies", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-sweep-")));
    try {
      const dir = repository(root);
      const head = git(dir, "rev-parse", "HEAD");
      const worktree = createIsolatedWorktree(dir, head, git(dir, "rev-parse", "HEAD^{tree}"));
      assert.ok(!("error" in worktree), "error" in worktree ? worktree.error : "");
      assert.deepEqual(worktree.linked, ["node_modules"]);
      const temporary = dirname(worktree.path);

      // Owned by this live process: never swept.
      assert.equal(abandonedTemporary(temporary), false);
      assert.ok(!sweepAbandonedWorktrees(dir).map((path) => basename(path)).includes(basename(temporary)));
      assert.ok(existsSync(join(worktree.path, "src", "a.js")));

      // The run is killed outright: its dispose never runs and its process is gone.
      writeFileSync(join(temporary, "owner.json"), JSON.stringify({ pid: exitedPid(), created: new Date().toISOString() }));
      assert.equal(abandonedTemporary(temporary), true);
      assert.ok(sweepAbandonedWorktrees(dir).map((path) => basename(path)).includes(basename(temporary)));

      assert.equal(existsSync(temporary), false);
      assert.equal(readFileSync(join(dir, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n", "the checkout's dependencies are intact");
      assert.doesNotMatch(git(dir, "worktree", "list", "--porcelain"), /diffci-scoped-/, "the registration is pruned");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the hook's unowned directories until they are older than any push verification", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-sweep-")));
    try {
      const dir = repository(root);
      const temporaryRoot = join(root, "tmp");
      const target = join(root, "deps");
      write(target, "keep.js", "kept\n");
      const hookDirectory = (name: string) => {
        const tree = join(temporaryRoot, name, "tree");
        write(tree, "src/a.js", "export const a = 1;\n");
        symlinkSync(target, join(tree, "node_modules"), "junction");
        return join(temporaryRoot, name);
      };
      const fresh = hookDirectory("diffci-push-Fresh1");
      const old = hookDirectory("diffci-push-Old123");
      const unrelated = join(temporaryRoot, "diffci-other-Old123");
      mkdirSync(unrelated, { recursive: true });
      const past = (Date.now() - UNOWNED_STALE_MS - 60_000) / 1000;
      utimesSync(old, past, past);
      utimesSync(unrelated, past, past);

      assert.deepEqual(sweepAbandonedWorktrees(dir, Date.now(), temporaryRoot), [old]);
      assert.equal(existsSync(old), false);
      assert.ok(existsSync(join(fresh, "tree", "src", "a.js")), "a push verification still running is left alone");
      assert.ok(existsSync(unrelated), "only DiffCI's own temporary directories are swept");
      assert.equal(readFileSync(join(target, "keep.js"), "utf8"), "kept\n", "nothing behind a link is deleted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the pre-push hook cleans up its worktree when interrupted", () => {
    const script = prePushHook("npx --no-install diffci");
    assert.match(script, /trap 'cleanup_worktree; exit 130' INT/);
    assert.match(script, /trap 'cleanup_worktree; exit 143' TERM HUP/);
    const syntax = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", windowsHide: true });
    assert.equal(syntax.status, 0, syntax.stderr);
  });
});
