// SPDX-License-Identifier: MIT
// Dispatch registries (2026-11-29, DentalPresence's D1 gateway): a test that loads a registry of handlers
// keyed by operation name depends on a changed handler only when its own code names one of its operations.
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { entryKeys, readDispatchRegistry, usesWholeRegistry } from "../../src/repo/dispatch-registry.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { readRepositoryConfig } from "../../src/repo/repo-config.js";

describe("reading a dispatch registry", () => {
  it("reads literal, identifier and constant-computed operation names", () => {
    const source = `const LOCAL = "c.local";\nexport const B = 'b.read';\nexport const ops = Object.freeze({ a: 1, "a.write": 2, [B]: 3, [LOCAL]() {}, 7: 4 });\n`;
    assert.deepEqual(entryKeys("e.mjs", source, "ops"), ["a", "a.write", "b.read", "c.local", "7"]);
  });
  it("leaves the names unknown when one cannot be read", () => {
    assert.equal(entryKeys("e.mjs", `export const ops = { ...other, a: 1 };\n`, "ops"), undefined);
    assert.equal(entryKeys("e.mjs", `export const ops = { [name()]: 1 };\n`, "ops"), undefined);
    assert.equal(entryKeys("e.mjs", `import { K } from "./k.mjs";\nexport const ops = { [K]: 1 };\n`, "ops"), undefined);
    assert.equal(entryKeys("e.mjs", `export const ops = build();\n`, "ops"), undefined);
  });
  it("maps each spread to the module it is imported from", () => {
    const files: Record<string, string> = {
      "g/worker.mjs": `import { aOps } from './a.mjs';\nimport { renamed as bOps } from './b.mjs';\nexport const ops = Object.freeze({ ...aOps, ...bOps, local: 1 });\n`,
      "g/a.mjs": `export const aOps = { "a.read": 1 };\n`,
      "g/b.mjs": `export const renamed = { "b.read": 1 };\n`,
    };
    const registry = readDispatchRegistry("g/worker.mjs", "ops", (path) => files[path], (_from, specifier) => `g/${specifier.slice(2)}`);
    assert.deepEqual(registry.entries, [{ module: "g/a.mjs", binding: "aOps", keys: ["a.read"] }, { module: "g/b.mjs", binding: "renamed", keys: ["b.read"] }]);
  });
  it("reads a computed name a handler imports from a contract module, one hop", () => {
    const files: Record<string, string> = {
      "g/worker.mjs": `import { aOps } from './a.mjs';\nexport const ops = { ...aOps };\n`,
      "g/a.mjs": `import { A_READ, A_LIMIT } from './a-contract.mjs';\nexport const aOps = { [A_READ]: () => A_LIMIT };\n`,
      "g/a-contract.mjs": `export const A_READ = "a.read";\nexport const A_LIMIT = 5;\n`,
      "g/b.mjs": `import { B_READ } from './b-contract.mjs';\nexport const bOps = { [B_READ]: () => 1 };\n`,
      "g/b-contract.mjs": `const B_READ = "b.read";\nexport { B_READ };\n`,
    };
    const resolve = (_from: string, specifier: string) => `g/${specifier.slice(2)}`;
    assert.deepEqual(readDispatchRegistry("g/worker.mjs", "ops", (path) => files[path], resolve).entries?.[0]?.keys, ["a.read"]);
    // A constant the contract does not export as a string literal declaration stays unknown.
    files["g/worker.mjs"] = `import { bOps } from './b.mjs';\nexport const ops = { ...bOps };\n`;
    assert.equal(readDispatchRegistry("g/worker.mjs", "ops", (path) => files[path], resolve).entries?.[0]?.keys, undefined);
  });
  it("refuses a registry whose spreads it cannot trace", () => {
    const read = (source: string) => readDispatchRegistry("w.mjs", "ops", () => source, (_from, s) => s);
    assert.ok(read(`const local = {};\nexport const ops = { ...local };\n`).error);
    assert.ok(read(`import { a } from 'pkg';\nexport const ops = { ...a };\n`).error);
    assert.ok(read(`export const other = {};\n`).error);
  });
  it("recognizes whole-registry use", () => {
    for (const use of ["Object.keys(ops)", "Object.entries( ops )", "{ ...ops }", "for (const k in ops)", "for (const [k] of ops)", "ops[name]", "ops?.[name]"]) assert.ok(usesWholeRegistry(use, "ops"), use);
    for (const use of [`ops["a.read"]`, "ops['a.read']", "ops.a", "createGateway({ operations: ops })", "opsList[name]"]) assert.ok(!usesWholeRegistry(use, "ops"), use);
  });
  it("accepts the declaration and rejects a malformed one", () => {
    const dir = join(tmpdir(), `diffci-registry-config-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "diffci.json"), JSON.stringify({ dispatchRegistries: [{ module: "gateway/worker.mjs", export: "ops" }] }));
      assert.deepEqual(readRepositoryConfig(dir).dispatchRegistries, [{ module: "gateway/worker.mjs", export: "ops" }]);
      writeFileSync(join(dir, "diffci.json"), JSON.stringify({ dispatchRegistries: [{ module: "../outside.mjs", export: "ops" }] }));
      assert.match(readRepositoryConfig(dir).configurationError ?? "", /dispatchRegistries/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dispatch-registry selection end to end", () => {
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const base = (declare: boolean): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^3.0.0" } }),
    "vitest.config.ts": `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["tests/**/*.test.ts"] } });\n`,
    ...(declare ? { "diffci.json": JSON.stringify({ dispatchRegistries: [{ module: "gateway/worker.mjs", export: "ops" }] }) } : {}),
    "gateway/handler.mjs": `export function createGateway(ops) { return (name) => ops[name](); }\n`,
    "gateway/worker.mjs": `import { aOps } from './a.mjs';\nimport { bOps } from './b.mjs';\nimport { dOps } from './d.mjs';\nimport { createGateway } from './handler.mjs';\nexport const ops = Object.freeze({ ...aOps, ...bOps, ...dOps });\nexport default createGateway(ops);\n`,
    "gateway/a.mjs": `import { shared } from './shared.mjs';\nexport const A_READ = "a.read";\nexport const aOps = { [A_READ]: () => shared + 1 };\n`,
    "gateway/b.mjs": `export const bOps = { "b.write": () => 2 };\n`,
    "gateway/d.mjs": `export const dOps = { "d.unused": () => 4 };\n`,
    "gateway/shared.mjs": `export const shared = 0;\n`,
    "client/a-client.mjs": `export const readA = (gateway) => gateway("a.read");\n`,
    "tests/a.test.ts": `import gateway from "../gateway/worker.mjs";\nimport { readA } from "../client/a-client.mjs";\nimport { test } from "vitest";\ntest("a", () => readA(gateway));\n`,
    "tests/b.test.ts": `import gateway from "../gateway/worker.mjs";\nimport { test } from "vitest";\ntest("b", () => gateway("b.write"));\n`,
    "tests/all.test.ts": `import { ops } from "../gateway/worker.mjs";\nimport { test } from "vitest";\ntest("all", () => Object.keys(ops).length);\n`,
  });
  async function selected(change: Record<string, string>, declare = true, overrides: Record<string, string> = {}): Promise<{ tests: string[]; evidence: string[] }> {
    const dir = join(tmpdir(), `diffci-registry-${randomUUID()}`);
    try {
      mkdirSync(dir, { recursive: true });
      write(dir, { ...base(declare), ...overrides });
      execSync("git init --quiet && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit --quiet -m base", { cwd: dir });
      const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      write(dir, change);
      execSync("git -c user.email=t@t -c user.name=t commit --quiet -am head", { cwd: dir });
      const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
      assert.ok(delta.success);
      const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
      const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
      return { tests: impact.affectedTests.map((t) => t.path).sort(), evidence: impact.evidence.map((e) => e.message) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("selects only the tests that name a changed handler's operations, and those that use the whole registry", async () => {
    const { tests, evidence } = await selected({ "gateway/a.mjs": `import { shared } from './shared.mjs';\nexport const A_READ = "a.read";\nexport const aOps = { [A_READ]: () => shared + 2 };\n` });
    assert.deepEqual(tests, ["tests/a.test.ts", "tests/all.test.ts"]);
    assert.ok(evidence.some((m) => m.includes("dispatch registry gateway/worker.mjs")), evidence.join("\n"));
  });
  it("follows a handler's own imports to its operations", async () => {
    assert.deepEqual((await selected({ "gateway/shared.mjs": `export const shared = 5;\n` })).tests, ["tests/a.test.ts", "tests/all.test.ts"]);
  });
  it("selects by a literal name in the test itself", async () => {
    assert.deepEqual((await selected({ "gateway/b.mjs": `export const bOps = { "b.write": () => 3 };\n` })).tests, ["tests/all.test.ts", "tests/b.test.ts"]);
  });
  it("selects every importer when the registry or a module it does not spread changes", async () => {
    const all = ["tests/a.test.ts", "tests/all.test.ts", "tests/b.test.ts"];
    assert.deepEqual((await selected({ "gateway/handler.mjs": `export function createGateway(ops) { return (name) => ops[name]?.(); }\n` })).tests, all);
    assert.deepEqual((await selected({ "gateway/worker.mjs": `import { aOps } from './a.mjs';\nimport { bOps } from './b.mjs';\nimport { dOps } from './d.mjs';\nimport { createGateway } from './handler.mjs';\nexport const ops = Object.freeze({ ...bOps, ...aOps, ...dOps });\nexport default createGateway(ops);\n` })).tests, all);
  });
  it("selects every importer without the declaration, or when the handler's names cannot be read", async () => {
    const all = ["tests/a.test.ts", "tests/all.test.ts", "tests/b.test.ts"];
    assert.deepEqual((await selected({ "gateway/b.mjs": `export const bOps = { "b.write": () => 3 };\n` }, false)).tests, all);
    const { tests, evidence } = await selected({ "gateway/b.mjs": `const extra = { "b.extra": () => 1 };\nexport const bOps = { ...extra, "b.write": () => 3 };\n` });
    assert.deepEqual(tests, all);
    assert.ok(evidence.some((m) => m.includes("could not be read statically")), evidence.join("\n"));
  });
  it("follows operation names kept in a contract module that the handler and its callers both import", async () => {
    const contract = {
      "gateway/a-contract.mjs": `export const A_READ = "a.read";\n`,
      "gateway/a.mjs": `import { shared } from './shared.mjs';\nimport { A_READ } from './a-contract.mjs';\nexport const aOps = { [A_READ]: () => shared + 1 };\n`,
      "client/a-client.mjs": `import { A_READ } from "../gateway/a-contract.mjs";\nexport const readA = (gateway) => gateway(A_READ);\n`,
    };
    const { tests } = await selected({ "gateway/a.mjs": `import { shared } from './shared.mjs';\nimport { A_READ } from './a-contract.mjs';\nexport const aOps = { [A_READ]: () => shared + 2 };\n` }, true, contract);
    assert.deepEqual(tests, ["tests/a.test.ts", "tests/all.test.ts"]);
  });
  it("keeps one importer to load a handler no test names, when nothing uses the whole registry", async () => {
    const named = { "tests/all.test.ts": `import { ops } from "../gateway/worker.mjs";\nimport { test } from "vitest";\ntest("all", () => ops["a.read"]());\n` };
    const { tests, evidence } = await selected({ "gateway/d.mjs": `export const dOps = { "d.unused": () => 5 };\n` }, true, named);
    assert.deepEqual(tests, ["tests/a.test.ts"]);
    assert.ok(evidence.some((m) => m.includes("is kept to load it")), evidence.join("\n"));
  });
});
