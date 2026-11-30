import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { measureCommands } from "../../src/client/command-batches.js";
import { measureCommand } from "../../src/client/verify-savings.js";

const print = (text: string) => `node -e "process.stdout.write(${JSON.stringify(text).replace(/"/g, "'")}); process.stderr.write('err')"`;

it("--tail-bytes 0 keeps no output, whether a selection runs as one command or several", () => {
  const options = { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 0 };
  for (const measurement of [measureCommand(print("hello"), options), measureCommands([print("hello")], options), measureCommands([print("a"), print("b")], options)]) {
    assert.equal(measurement.exitCode, 0, measurement.stderrTail);
    assert.equal(measurement.stdoutTail, "");
    assert.equal(measurement.stderrTail, "");
  }
});

it("a tail is at most tailBytes bytes and never starts inside a character", () => {
  const measurement = measureCommand(print("abc\u00e9\u00e9\u00e9"), { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 3 });
  assert.equal(measurement.stdoutTail, "\u00e9");
  assert.ok(Buffer.byteLength(measurement.stdoutTail, "utf8") <= 3);
  assert.equal(measureCommand(print("abcdef"), { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 4 }).stdoutTail, "cdef");
});

it("a selection split into several commands keeps a tail of at most tailBytes bytes too", () => {
  const measurement = measureCommands([print("abc"), print("\u00e9\u00e9\u00e9")], { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 3 });
  assert.equal(measurement.exitCode, 0, measurement.stderrTail);
  // "abc" + "\u00e9" is 5 bytes and its last 3 are "c\u00e9". Before, the joined parts were cut by characters.
  assert.equal(measurement.stdoutTail, "c\u00e9");
  assert.ok(Buffer.byteLength(measurement.stdoutTail, "utf8") <= 3);
});

it("a timed-out command on Windows ends its whole process tree, not only cmd.exe (2026-11-30)", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-tree-kill-"));
  try {
    // parent.js starts a grandchild that records its pid and sleeps; both outlive the 3 s limit.
    writeFileSync(join(dir, "child.js"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
setTimeout(() => {}, 60_000);
`);
    writeFileSync(join(dir, "parent.js"), `require("child_process").spawn(process.execPath, [${JSON.stringify(join(dir, "child.js"))}], { stdio: "inherit" });
setTimeout(() => {}, 60_000);
`);
    const measurement = measureCommand("node parent.js", { cwd: dir, timeoutMs: 3_000, tailBytes: 1_000 });
    assert.equal(measurement.timedOut, true, measurement.stderrTail);
    assert.ok(measurement.wallMs < 30_000, `ended at the limit, not the backstop (${measurement.wallMs} ms)`);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    let alive = true;
    for (let attempt = 0; attempt < 20 && alive; attempt++) {
      try { process.kill(pid, 0); await new Promise((done) => setTimeout(done, 250)); } catch { alive = false; }
    }
    assert.equal(alive, false, `grandchild ${pid} still running after the time-out`);
  } finally {
    for (let attempt = 0; attempt < 20; attempt++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((done) => setTimeout(done, 500)); }
    }
  }
});

it("a command that finishes in time keeps its exit code and output under the Windows launcher", () => {
  const ok = measureCommand(print("hello"), { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 1_000 });
  assert.equal(ok.exitCode, 0, ok.stderrTail);
  assert.equal(ok.timedOut, false);
  assert.match(ok.stdoutTail, /hello/);
  const failed = measureCommand("node -e \"process.exit(3)\"", { cwd: tmpdir(), timeoutMs: 60_000, tailBytes: 1_000 });
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.timedOut, false);
});
