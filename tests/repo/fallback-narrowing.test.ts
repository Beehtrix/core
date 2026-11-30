// SPDX-License-Identifier: MIT
// Rules added from the DentalPresence replay (2026-10-28): test-list edits, dependency bumps, word-level
// path naming, and test-script phases.
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeGitDelta, exportsRemapTargets, packageJsonChange, testListEdit } from "../../src/git/git-diff.js";
import { npmLockAffectedDependencies } from "../../src/repo/npm-lockfile.js";
import { contentNamesPath, referencePattern, referenceTokens, repositoryFileReader, resolveFileReferences, scriptNamesPath, type ReferenceResolutionInput } from "../../src/repo/file-references.js";
import { workflowFeedsTests } from "../../src/repo/workflow-test-steps.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

const pattern = (path: string, ancestors = true) => referencePattern(referenceTokens(path, { ancestors }));

describe("testListEdit", () => {
  const list = "tsx --conditions react-server --test ops/a.test.mjs scripts/b.test.mjs \"src/**/*.test.ts\" && node scripts/test-security.js";
  it("reports test files added to or removed from a --test file list", () => {
    assert.deepEqual(testListEdit(list, list.replace("ops/a.test.mjs", "ops/a.test.mjs ops/new.test.mjs")), { added: ["ops/new.test.mjs"], removed: [] });
    assert.deepEqual(testListEdit(list, list.replace("scripts/b.test.mjs ", "")), { added: [], removed: ["scripts/b.test.mjs"] });
  });
  it("rejects every other edit", () => {
    assert.equal(testListEdit(list, list.replace("--test", "--test --test-concurrency=1")), undefined);
    assert.equal(testListEdit(list, list.replace("ops/a.test.mjs", "ops/a.test.mjs ops/helper.mjs")), undefined);
    assert.equal(testListEdit(list, list.replace("node scripts/test-security.js", "node scripts/test-security.js extra.test.mjs")), undefined);
    assert.equal(testListEdit(list, `${list} && node scripts/more.js`), undefined);
    assert.equal(testListEdit(list, list.replace("ops/a.test.mjs scripts/b.test.mjs", "scripts/b.test.mjs ops/a.test.mjs")), undefined);
  });
});

describe("packageJsonChange", () => {
  const pkg = (fields: Record<string, unknown>) => JSON.stringify({ name: "x", scripts: { test: "node --test a.test.js" }, dependencies: { a: "1.0.0" }, ...fields });
  it("treats a test-list edit as data and reports the added tests", () => {
    assert.deepEqual(packageJsonChange(pkg({}), pkg({ scripts: { test: "node --test a.test.js b.test.js" } })), { kind: "data", testScriptAddedPaths: ["b.test.js"], changedDependencies: [], specifiersOnly: false });
  });
  it("reports dependency-only edits by name and keeps other behavioral fields behavioral", () => {
    assert.deepEqual(packageJsonChange(pkg({}), pkg({ dependencies: { a: "1.1.0", b: "2.0.0" } })), { kind: "dependencies", testScriptAddedPaths: [], changedDependencies: ["a", "b"], specifiersOnly: false });
    assert.equal(packageJsonChange(pkg({}), pkg({ peerDependencies: { a: "1" } })).kind, "behavioral");
    assert.equal(packageJsonChange(pkg({}), pkg({ overrides: { a: "1" } })).kind, "behavioral");
  });
  it("marks request-only edits, and nothing that adds, removes or moves a dependency", () => {
    const specifiersOnly = (fields: Record<string, unknown>) => packageJsonChange(pkg({}), pkg(fields)).specifiersOnly;
    assert.equal(specifiersOnly({ dependencies: { a: "1.1.0" } }), true);
    assert.equal(specifiersOnly({ dependencies: { a: "1.1.0" }, description: "metadata is fine" }), true);
    assert.equal(specifiersOnly({ dependencies: {}, devDependencies: { a: "1.0.0" } }), false);
    assert.equal(specifiersOnly({ dependencies: { a: "1.0.0", b: "1.0.0" } }), false);
    assert.equal(specifiersOnly({ dependencies: {} }), false);
    assert.equal(specifiersOnly({ dependencies: { a: "1.1.0" }, version: "2.0.0" }), false);
    assert.equal(specifiersOnly({ dependencies: { a: "1.1.0" }, scripts: { test: "node --test a.test.js", build: "tsc" } }), false);
  });
  it("classifies the fields #48 reviewed", () => {
    assert.equal(packageJsonChange(pkg({}), pkg({ maintainers: ["someone"] })).kind, "metadata");
    assert.equal(packageJsonChange(pkg({}), pkg({ man: ["./man/x.1"] })).kind, "data");
    for (const field of ["engines", "packageManager", "sideEffects", "browserslist", "prettier"]) {
      assert.equal(packageJsonChange(pkg({}), pkg({ [field]: "changed" })).kind, "behavioral", field);
    }
  });
});

describe("npmLockAffectedDependencies", () => {
  const lock = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { a: "^1", b: "^1" } }, ...packages } });
  const base = {
    "node_modules/a": { version: "1.0.0", dependencies: { shared: "^1" } },
    "node_modules/b": { version: "1.0.0" },
    "node_modules/shared": { version: "1.0.0" },
    "node_modules/c": { version: "1.0.0", peerDependencies: { b: "^1" } },
  };
  it("attributes a direct bump, and a transitive bump to every direct dependency that reaches it", () => {
    assert.deepEqual(npmLockAffectedDependencies(lock(base), lock({ ...base, "node_modules/b": { version: "1.1.0" } }), ["a", "b", "c"]), ["b", "c"]);
    assert.deepEqual(npmLockAffectedDependencies(lock(base), lock({ ...base, "node_modules/shared": { version: "1.0.1" } }), ["a", "b", "c"]), ["a"]);
  });
  it("attributes nested installs through Node resolution", () => {
    const after = { ...base, "node_modules/a/node_modules/shared": { version: "2.0.0" }, "node_modules/a": { version: "1.0.0", dependencies: { shared: "^2" } } };
    assert.deepEqual(npmLockAffectedDependencies(lock(base), lock(after), ["a", "b", "c"]), ["a"]);
  });
  it("returns undefined for what it does not model", () => {
    assert.equal(npmLockAffectedDependencies(lock(base), lock({ ...base, "node_modules/orphan": { version: "1.0.0" } }), ["a", "b", "c"]), undefined);
    assert.equal(npmLockAffectedDependencies(lock(base), lock({ ...base, "packages/web": { version: "1.0.0" } }), ["a", "b", "c"]), undefined);
    assert.equal(npmLockAffectedDependencies(JSON.stringify({ lockfileVersion: 1, dependencies: {} }), lock(base), ["a"]), undefined);
    assert.equal(npmLockAffectedDependencies("{", lock(base), ["a"]), undefined);
  });
});

describe("word-level naming", () => {
  it("does not read a sibling file in a script as naming its directory", () => {
    const target = "ops/cloudflare/api.json";
    const body = "tsx --test ops/cloudflare/src/a.test.mjs \"scripts/[!d]*.test.ts\" && node scripts/test-security.js";
    assert.equal(scriptNamesPath(body, target, pattern(target)), false);
    assert.equal(scriptNamesPath("node scripts/check.mjs ops/cloudflare", target, pattern(target)), true);
    assert.equal(scriptNamesPath("eslint ops/cloudflare/", target, pattern(target)), true);
    assert.equal(scriptNamesPath("cat ops/*/api.json", target, pattern(target)), true);
    // Bracket classes are widened, so an unsupported class can only over-match.
    assert.equal(scriptNamesPath("node --test \"scripts/[!d]*.test.ts\"", "scripts/check.test.ts", pattern("scripts/check.test.ts")), true);
    assert.equal(scriptNamesPath("node -e \"require('./ops/cloudflare/x.js')\"", target, pattern(target)), true);
  });
  it("reads a bare file name in a script as the file in the script's own directory", () => {
    const target = "packages/alint/vitest.config.mts";
    assert.equal(scriptNamesPath("vitest run -c vitest.config.mts", target, pattern(target), { ancestors: false, cwd: "apps/cli" }), false);
    assert.equal(scriptNamesPath("vitest run -c vitest.config.mts", target, pattern(target), { ancestors: false, cwd: "packages/alint" }), true);
    assert.equal(scriptNamesPath("cd ../../packages/alint && vitest -c vitest.config.mts", target, pattern(target), { ancestors: false, cwd: "apps/cli" }), true);
    assert.equal(scriptNamesPath("pnpm -r exec vitest -c vitest.config.mts", target, pattern(target), { ancestors: false }), true);
  });
  it("resolves relative paths in content from the reader's directory or the root", () => {
    const target = "ops/cloudflare/src/index.js";
    assert.equal(contentNamesPath(`{ "main": "./src/index.js" }`, "ops/builder/wrangler.jsonc", target, pattern(target), true), false);
    assert.equal(contentNamesPath(`{ "main": "./src/index.js" }`, "ops/cloudflare/wrangler.jsonc", target, pattern(target), true), true);
    assert.equal(contentNamesPath(`readFile(new URL("./index.js", import.meta.url))`, "ops/cloudflare/src/a.test.mjs", target, pattern(target), true), true);
    assert.equal(contentNamesPath(`join(root, "src", "index.js")`, "scripts/x.mjs", target, pattern(target), true), true);
    assert.equal(contentNamesPath("see ops/cloudflare/src/other.js", "scripts/x.mjs", target, pattern(target), true), false);
    assert.equal(contentNamesPath("`${root}/ops/cloudflare/src/index.js`", "scripts/x.mjs", target, pattern(target), true), true);
  });
  it("needs a directory name before code elsewhere names a reader's reader by its bare file name", () => {
    // LobeHub (2026-11-06): root package.json -> scripts/hotfixWorkflow/index.ts -> every `'index.ts'`.
    const target = "scripts/hotfixWorkflow/index.ts";
    const bare = pattern(target, false);
    assert.equal(contentNamesPath(`export const entry = 'index.ts';`, "packages/ui/src/build.ts", target, bare, false), false);
    assert.equal(contentNamesPath(`spawn('tsx', ['index.ts'], { cwd: 'scripts/hotfixWorkflow' })`, "packages/ui/src/build.ts", target, bare, false), true);
    assert.equal(contentNamesPath(`spawn('tsx', [join(dir, 'index.ts')]); readdirSync('scripts')`, "tools/run-all.ts", target, bare, false), true);
    assert.equal(contentNamesPath(`import('./' + 'index.ts')`, "scripts/hotfixWorkflow/cli.ts", target, bare, false), true);
    assert.equal(contentNamesPath(`cd somewhere && tsx index.ts`, "tools/run.sh", target, bare, false), true);
    assert.equal(contentNamesPath(`export const entry = 'index.ts';`, "packages/ui/src/build.ts", target, pattern(target), true), true);
  });
  it("reads a glob as the paths it matches and a leading variable as an unknown directory", () => {
    const target = "packages/database/migrations/0199.sql";
    const action = ".github/actions/overlay/action.yml";
    assert.equal(contentNamesPath("paths:\n  - 'packages/sdk/**'", ".github/workflows/release.yml", target, pattern(target), true), false);
    assert.equal(contentNamesPath("paths:\n  - 'packages/*/migrations/**'", ".github/workflows/release.yml", target, pattern(target), true), true);
    assert.equal(contentNamesPath("paths:\n  - 'packages/**'", ".github/workflows/release.yml", target, pattern(target), true), true);
    assert.equal(contentNamesPath(`bash "$GITHUB_ACTION_PATH/../../packages/sync.sh"`, action, target, pattern(target), true), false);
    assert.equal(contentNamesPath(`ls "$ROOT/packages/database"`, action, target, pattern(target), true), true);
    assert.equal(contentNamesPath(`cat "$ROOT/$NAME/migrations"`, action, target, pattern(target), true), true);
    assert.equal(contentNamesPath("files: '../packages/**'", action, target, pattern(target), true), true);
    // A bare directory name counts only between quotes or slashes, not in a comment's prose.
    assert.equal(contentNamesPath(`run: cat "packages/sdk/x.json"\n# onto the overlay packages, and`, action, target, pattern(target), true), false);
    assert.equal(contentNamesPath(`run: ls "packages"`, action, target, pattern(target), true), true);
    assert.equal(contentNamesPath("require(`${process.env.GITHUB_WORKSPACE}/.github/packages/check.cjs`)", action, target, pattern(target), true), false);
  });
  it("does not count a path in a list of files to skip as reading it", () => {
    // LobeHub, 2026-11-05: knip, alint, a Vitest config and tsconfig.json each named the stylex
    // migration's data files only to ignore them, and every change to those files ran the full suite.
    const target = "scripts/stylexMigration/verification/fixtures/assets/manifest.json";
    assert.equal(contentNamesPath("export default {\n  ignore: [\n    'packages/**',\n    'scripts/**',\n  ],\n};", "knip.ts", target, pattern(target), true), false);
    // Braces and classes in earlier globs of the same list are balanced, not read as an enclosing object.
    assert.equal(contentNamesPath("export default {\n  ignore: [\n    'src/**/*.spec.ts{x,}',\n    'src/[!_]*.ts',\n    // Other directories\n    'scripts/**',\n  ],\n};", "knip.ts", target, pattern(target), true), false);
    assert.equal(contentNamesPath(`[[config.group]]\nignores = [ "**/*.test.ts", "**/fixtures/**" ]`, "alint.config.toml", target, pattern(target), true), false);
    assert.equal(contentNamesPath("test: { exclude: ['**/node_modules/**', 'fixtures/**'] }", "packages/alint/vitest.config.mts", target, pattern(target), true), false);
    assert.equal(contentNamesPath(`{ "exclude": ["e2e/**", "scripts/stylexMigration/**"], "include": ["src/**/*.ts"] }`, "tsconfig.json", target, pattern(target), true), false);
    assert.equal(contentNamesPath(`{ "testPathIgnorePatterns": ["<rootDir>/scripts/"] }`, "jest.config.json", target, pattern(target), true), false);
    // Lists of files to process still name them, including one beside an exclusion list.
    assert.equal(contentNamesPath(`{ "exclude": ["e2e/**"], "include": ["scripts/**/*.json"] }`, "tsconfig.json", target, pattern(target), true), true);
    assert.equal(contentNamesPath(`files = [ "scripts/**" ]\nignores = [ "**/*.test.ts" ]`, "alint.config.toml", target, pattern(target), true), true);
    assert.equal(contentNamesPath("const ignore = 1;\nreadFileSync('scripts/stylexMigration/verification/fixtures/assets/manifest.json')", "scripts/x.ts", target, pattern(target), true), true);
    assert.equal(contentNamesPath("copy({ targets: [{ src: 'scripts/**', ignore: ['x'] }] })", "vite.config.ts", target, pattern(target), true), true);
  });
});

describe("repositoryFileReader", () => {
  it("reads a source file that contains a NUL byte, but not a binary asset", () => {
    const dir = join(tmpdir(), `diffci-nul-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "split.ts"), "export const SEPARATOR = \"\0\";\n");
      writeFileSync(join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
      const read = repositoryFileReader(dir);
      assert.equal(read("split.ts"), "export const SEPARATOR = \"\0\";\n");
      assert.equal(read("image.png"), undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("test-script phases", () => {
  function input(files: Record<string, string>, testPhases: boolean): ReferenceResolutionInput {
    return {
      files: Object.keys(files).sort(), read: (path) => files[path],
      isTestFile: (path) => /\.test\.[cm]?[jt]s$/.test(path), isDocumentation: (path) => /\.mdx?$/.test(path),
      inGraph: () => false, isCodeFile: (path) => /\.[cm]?[jt]sx?$/.test(path),
      workflowFeedsTests: (content, names) => workflowFeedsTests(content, names), testPhases,
    };
  }
  const files = {
    "data/rules.json": "{}",
    "scripts/test-security.js": `fs.readdirSync(path.join(root, "data"))`,
    "package.json": JSON.stringify({ scripts: { test: "node --test && node scripts/test-security.js" } }),
  };
  it("covers a reader the test script runs directly by returning that phase", () => {
    const result = resolveFileReferences("data/rules.json", input(files, true));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.phases, ["node scripts/test-security.js"]);
  });
  it("fails closed without the option, or when the script also names the reader another way", () => {
    assert.match(resolveFileReferences("data/rules.json", input(files, false)).unresolvable[0] ?? "", /runs scripts\/test-security\.js/);
    const piped = { ...files, "package.json": JSON.stringify({ scripts: { test: "node --test && node scripts/test-security.js | tee log" } }) };
    assert.equal(resolveFileReferences("data/rules.json", input(piped, true)).phases.length, 0);
  });
});

describe("dependency bumps end to end", () => {
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const lock = (versions: Record<string, string>) => JSON.stringify({
    name: "fixture", lockfileVersion: 3,
    packages: { "": { dependencies: { left: "^1", right: "^1" }, devDependencies: { tooling: "^1" } },
      ...Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])) },
  }, null, 2);
  const manifest = (left: string, tooling = "^1") => JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" },
    dependencies: { left, right: "^1" }, devDependencies: { tooling } }, null, 2);
  const files = {
    "package.json": manifest("^1"),
    "package-lock.json": lock({ left: "1.0.0", right: "1.0.0", tooling: "1.0.0" }),
    "src/uses-left.js": `import left from "left";\nexport const value = left;\n`,
    "src/uses-left.test.js": `import { value } from "./uses-left.js";\nimport test from "node:test";\ntest("l", () => value);\n`,
    "src/uses-right.test.js": `import right from "right";\nimport test from "node:test";\ntest("r", () => right);\n`,
    // package.json is still resolved by reference: whoever reads it is selected too.
    "tests/manifest.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("m", () => readFileSync("package.json", "utf8"));\n`,
  };
  async function analyze(dir: string, change: Record<string, string>) {
    const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    execSync("git add -A && git commit --quiet -m head", { cwd: dir });
    const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return { delta: delta.delta, impact: new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) }) };
  }
  it("selects the tests that import a bumped package, and falls back for one nothing imports", async () => {
    const dir = join(tmpdir(), `diffci-deps-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, files);
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      const bump = await analyze(dir, { "package.json": manifest("^1.1.0"), "package-lock.json": lock({ left: "1.1.0", right: "1.0.0", tooling: "1.0.0" }) });
      assert.deepEqual(bump.delta.analysis.changedDependencies, ["left"]);
      assert.deepEqual(bump.impact.evidence.filter((e) => /could not be resolved/.test(e.message)).map((e) => e.message), []);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["src/uses-left.test.js", "tests/manifest.test.js"]);
      // Typecheck and build tasks still see that dependencies changed.
      assert.ok(bump.impact.riskSignals.some((signal) => signal.reason === "DEPENDENCY_MANIFEST"));
      const tool = await analyze(dir, { "package.json": manifest("^1.1.0", "^2"), "package-lock.json": lock({ left: "1.1.0", right: "1.0.0", tooling: "2.0.0" }) });
      assert.deepEqual(tool.impact.fallbackReasons, ["Dependency tooling changed and no repository source imports it; full validation required"]);
      // A manifest edit the lockfile does not reflect stays global.
      const unlocked = await analyze(dir, { "package.json": manifest("^1.2.0", "^2") });
      assert.ok(unlocked.impact.fallbackReasons.some((reason) => reason.startsWith("Dependency manifest changed")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not fall back when a release bumps only the version in package.json and the lockfile", async () => {
    const dir = join(tmpdir(), `diffci-version-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    const versioned = (version: string) => ({
      "package.json": JSON.stringify({ ...JSON.parse(manifest("^1")), version }, null, 2),
      "package-lock.json": JSON.stringify({ ...JSON.parse(lock({ left: "1.0.0", right: "1.0.0", tooling: "1.0.0" })), version,
        packages: { ...JSON.parse(lock({ left: "1.0.0", right: "1.0.0", tooling: "1.0.0" })).packages, "": { version, dependencies: { left: "^1", right: "^1" }, devDependencies: { tooling: "^1" } } } }, null, 2),
    });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, { ...files, ...versioned("1.0.0") });
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      const release = await analyze(dir, versioned("1.0.1"));
      assert.deepEqual(release.delta.analysis.changedDependencies, []);
      assert.equal(release.delta.analysis.lockfileChanged, false);
      assert.deepEqual(release.impact.fallbackReasons, []);
      assert.deepEqual(release.impact.affectedTests.map((t) => t.path), ["tests/manifest.test.js"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("workspace package manifests (LobeHub, 2026-11-03)", () => {
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const member = (fields: Record<string, unknown>) => JSON.stringify({ name: "@fx/a", version: "1.0.0", type: "module", scripts: { build: "tsc" }, dependencies: { left: "^1" }, ...fields }, null, 2);
  const files = {
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }, null, 2),
    "packages/a/package.json": member({}),
    "packages/a/src/index.js": "export const a = 1;\n",
    "packages/a/src/index.test.js": `import { a } from "./index.js";\nimport test from "node:test";\ntest("a", () => a);\n`,
    "src/other.test.js": `import test from "node:test";\ntest("o", () => 1);\n`,
  };
  async function analyze(dir: string, change: Record<string, string>) {
    const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    execSync("git add -A && git commit --quiet -m head", { cwd: dir });
    const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
  }
  it("narrows a version bump and keeps dependency and script edits global with a named reason", async () => {
    const dir = join(tmpdir(), `diffci-ws-manifest-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, files);
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      const version = await analyze(dir, { "packages/a/package.json": member({ version: "1.1.0", description: "released" }) });
      assert.deepEqual(version.fallbackReasons, []);
      const dependency = await analyze(dir, { "packages/a/package.json": member({ version: "1.1.0", description: "released", dependencies: { left: "^2" } }) });
      // No lockfile is committed, so the bump is attributed to `left`, which nothing imports.
      assert.deepEqual(dependency.fallbackReasons, ["Dependency left changed and no repository source imports it; full validation required"]);
      const script = await analyze(dir, { "packages/a/package.json": member({ version: "1.1.0", description: "released", dependencies: { left: "^2" }, scripts: { build: "tsc -b" } }) });
      assert.equal(script.fallbackReasons.length, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("exports remaps (LobeHub model-bank, 2026-11-06)", () => {
  const pkg = (exports: unknown, fields: Record<string, unknown> = {}) => JSON.stringify({ name: "@fx/bank", version: "1.0.0", scripts: { build: "tsc" }, exports, ...fields });
  it("returns the old and new targets of every changed subpath", () => {
    const before = pkg({ ".": "./src/index.ts", "./qwen": "./src/qwen.ts", "./xai": "./src/xai.ts" });
    const after = pkg({ ".": "./src/index.ts", "./qwen": { types: "./src/qwen/index.d.ts", default: "./src/qwen/index.ts" }, "./xai": "./src/xai.ts" });
    assert.deepEqual(exportsRemapTargets(before, after), { targets: ["./src/qwen.ts", "./src/qwen/index.d.ts", "./src/qwen/index.ts"], dataChanged: false });
    assert.deepEqual(exportsRemapTargets(pkg("./a.js"), pkg("./b.js", { version: "1.1.0" })), { targets: ["./a.js", "./b.js"], dataChanged: true });
  });
  it("declines patterns, non-relative targets and any other behavioral edit", () => {
    assert.equal(exportsRemapTargets(pkg({ "./*": "./src/*.ts" }), pkg({ "./*": "./lib/*.ts" })), undefined);
    assert.equal(exportsRemapTargets(pkg({ ".": "./a.js" }), pkg({ ".": "pkg/a.js" })), undefined);
    assert.equal(exportsRemapTargets(pkg({ ".": "./a.js" }), pkg({ ".": "./b.js" }, { type: "module" })), undefined);
    assert.equal(exportsRemapTargets(pkg({ ".": "./a.js" }), pkg({ ".": "./b.js" }, { scripts: { build: "tsc -b" } })), undefined);
    assert.equal(exportsRemapTargets(pkg({ ".": "./a.js" }), pkg({ ".": "./a.js" }, { version: "2.0.0" })), undefined);
  });
  it("selects the dependents of a remapped subpath instead of the full suite", async () => {
    const dir = join(tmpdir(), `diffci-exports-remap-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    const write = (files: Record<string, string>) => { for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); } };
    const bank = (qwen: string) => JSON.stringify({ name: "@fx/bank", version: "1.0.0", type: "module", exports: { "./qwen": qwen, "./xai": "./src/xai.js" } }, null, 2);
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write({
        "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }, null, 2),
        "packages/bank/package.json": bank("./src/qwen.js"),
        "packages/bank/src/qwen.js": "export const qwen = 1;\n",
        "packages/bank/src/qwen/index.js": "export const qwen = 2;\n",
        "packages/bank/src/xai.js": "export const xai = 1;\n",
        "packages/bank/src/qwen/index.test.js": `import { qwen } from "./index.js";\nimport test from "node:test";\ntest("q", () => qwen);\n`,
        "packages/bank/src/xai.test.js": `import { xai } from "./xai.js";\nimport test from "node:test";\ntest("x", () => xai);\n`,
      });
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      write({ "packages/bank/package.json": bank("./src/qwen/index.js") });
      rmSync(join(dir, "packages/bank/src/qwen.js"));
      execSync("git add -A && git commit --quiet -m head", { cwd: dir });
      const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
      assert.ok(delta.success);
      assert.deepEqual(delta.delta.analysis.exportsRemaps, { "packages/bank/package.json": { targets: ["packages/bank/src/qwen.js", "packages/bank/src/qwen/index.js"], dataChanged: false } });
      const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
      const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
      assert.deepEqual(impact.fallbackReasons, [], JSON.stringify(impact.evidence.filter((e) => e.reason === "UNKNOWN_FILE" || e.reason === "DEPENDENCY_MANIFEST")));
      assert.deepEqual(impact.affectedTests.map((t) => t.path), ["packages/bank/src/qwen/index.test.js"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("dependencies nothing imports (2026-11-04)", () => {
  // DentalPresence: bumping @diffci.com/diffci, a CLI its package.json scripts run as `diffci`, ran all
  // 601 tests, and a Dockerfile copying package.json to install from it blocked every dependency bump.
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const manifest = (cli: string, test = "node --test", pkg = "@acme/cli") => JSON.stringify({ name: "fixture", type: "module",
    scripts: { test, "acme:check": "acme check" }, devDependencies: { [pkg]: cli } }, null, 2);
  const lock = (version: string, bin: unknown = { acme: "bin/acme.js" }, pkg = "@acme/cli") => JSON.stringify({ name: "fixture", lockfileVersion: 3,
    packages: { "": { devDependencies: { [pkg]: "^1" } }, [`node_modules/${pkg}`]: { version, ...(bin ? { bin } : {}) } } }, null, 2);
  const files = {
    "package.json": manifest("^1"),
    "package-lock.json": lock("1.0.0"),
    "Dockerfile": "FROM node:22\n# Match the SDK version pinned in package.json\nCOPY package.json package-lock.json ./\nRUN npm ci\n",
    "src/a.js": "export const a = 1;\n",
    "src/a.test.js": `import { a } from "./a.js";\nimport test from "node:test";\ntest("a", () => a);\n`,
    "tests/acme.test.js": `import { spawnSync } from "node:child_process";\nimport test from "node:test";\ntest("cli", () => spawnSync("acme", ["--version"]));\n`,
  };
  async function bump(extra: Record<string, string> = {}, change: Record<string, string> = {}) {
    const dir = join(tmpdir(), `diffci-cli-dep-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, { ...files, ...extra });
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      write(dir, { "package.json": manifest("^1.1.0"), "package-lock.json": lock("1.1.0"), ...change });
      execSync("git add -A && git commit --quiet -m head", { cwd: dir });
      const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
      const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
      assert.ok(delta.success);
      const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
      return new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("selects only the tests that run a CLI's executable when its version is bumped", async () => {
    const impact = await bump();
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(impact.affectedTests.map((t) => t.path), ["tests/acme.test.js"]);
  });

  it("falls back when the test script runs it, or a workflow runs it before tests", async () => {
    const viaScript = await bump({ "package.json": manifest("^1", "node --test && acme check") }, { "package.json": manifest("^1.1.0", "node --test && acme check") });
    assert.match(viaScript.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
    const workflow = "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx acme prepare\n      - run: npm test\n";
    const viaWorkflow = await bump({ ".github/workflows/ci.yml": workflow });
    assert.match(viaWorkflow.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
  });

  it("skips a script that names the CLI only when the repository declares it selects no tests (2026-11-30)", async () => {
    // DentalPresence's scripts/bump-cli-pins.mjs names @diffci.com/diffci and only its bump workflow runs it.
    const script = `// Run by .github/workflows/bump.yml\nconst PACKAGE = "@acme/cli";\nexport default PACKAGE;\n`;
    const workflow = "on: schedule\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/bump-pins.mjs\n";
    const extra = { "scripts/bump-pins.mjs": script, ".github/workflows/bump.yml": workflow };
    const undeclared = await bump(extra);
    assert.match(undeclared.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
    const declared = await bump({ ...extra, "diffci.json": JSON.stringify({ selectsNoTests: [{ files: ["scripts/bump-pins.mjs"], because: "run only by the bump workflow" }] }) });
    assert.deepEqual(declared.fallbackReasons, []);
    assert.deepEqual(declared.affectedTests.map((t) => t.path), ["tests/acme.test.js"]);
    assert.ok(declared.evidence.some((e) => e.message === "scripts/bump-pins.mjs names @acme/cli but selects no tests: run only by the bump workflow (diffci.json selectsNoTests)"));
  });

  it("falls back for a package with no executable, which only tooling can load", async () => {
    const impact = await bump({ "package-lock.json": lock("1.0.0", null) }, { "package-lock.json": lock("1.1.0", null) });
    assert.match(impact.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
  });

  it("keeps a Dockerfile that reads package.json in a RUN step unresolvable", async () => {
    const impact = await bump({ "Dockerfile": "FROM node:22\nCOPY package.json ./\nRUN node -p \"require('./package.json').version\"\n" });
    assert.ok(impact.fallbackReasons.includes("Unknown changed file: package.json"));
  });

  it("narrows when only agent configs and a tsconfig exclude name it (2026-11-07, DentalPresence)", async () => {
    const impact = await bump({
      "tsconfig.json": JSON.stringify({ compilerOptions: {}, exclude: ["node_modules", "acme"] }),
      ".mcp.json": JSON.stringify({ mcpServers: { acme: { command: "npx", args: ["--yes", "--package", "@acme/cli@1.0.0", "acme-mcp"] } } }),
      ".cursor/mcp.json": JSON.stringify({ mcpServers: { acme: { command: "npx", args: ["@acme/cli@1.0.0"] } } }),
      ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "npx --no-install acme agent-stop" }] }] } }),
    });
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(impact.affectedTests.map((t) => t.path), ["tests/acme.test.js"]);
  });

  it("narrows a DiffCI bump that its own verify workflow runs, but not another CLI's", async () => {
    const workflow = "on: push\njobs:\n  v:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: npx --no-install diffci verify --base a --head b\n";
    const diffci = (version: string) => ({
      "package.json": manifest(`^${version}`, "node --test", "@diffci.com/diffci"),
      "package-lock.json": lock(`${version}`, { diffci: "cli.js" }, "@diffci.com/diffci"),
    });
    const config = JSON.stringify({ agentDefaultCommand: "npm run diffci:verify", mode: "verify-changed" });
    const impact = await bump({ ...diffci("1.0.0"), ".github/workflows/diffci-verify.yml": workflow, "diffci.config.json": config }, diffci("1.1.0"));
    assert.deepEqual(impact.fallbackReasons, []);
    const other = await bump({ ".github/workflows/ci.yml": workflow.replace("npx --no-install diffci verify --base a --head b", "npx acme prepare\n      - run: npm test") });
    assert.match(other.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
  });

  it("still falls back when a tsconfig loads it outside include and exclude", async () => {
    const impact = await bump({ "tsconfig.json": JSON.stringify({ compilerOptions: { types: ["@acme/cli"] }, exclude: ["acme"] }) });
    assert.match(impact.fallbackReasons.join("\n"), /@acme\/cli changed and no repository source imports it/);
  });

  it("runs no tests for a change to agent configuration alone", async () => {
    const mcp = (version: string) => JSON.stringify({ mcpServers: { acme: { command: "npx", args: [`@acme/cli@${version}`] } } });
    const impact = await bump({ ".mcp.json": mcp("1.0.0") }, { "package.json": manifest("^1"), "package-lock.json": lock("1.0.0"), ".mcp.json": mcp("1.1.0"), ".cursor/rules/acme.mdc": "---\nalwaysApply: true\n---\nRun acme.\n" });
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(impact.affectedTests, []);
  });

  it("ignores a Dockerfile that names package.json only in comments", async () => {
    const impact = await bump({ "ops/runner/Dockerfile": "FROM ubuntu:24.04\n# Node 22, matching this repo's package.json engines requirement\nRUN apt-get update\n" });
    assert.deepEqual(impact.fallbackReasons, []);
  });
});
