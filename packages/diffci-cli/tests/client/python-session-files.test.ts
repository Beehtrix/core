import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { canHandOffNox, pythonSetupInputReader, readPythonSessionFile, withSessionEnvironment } from "../../src/client/python-session-files.js";

test("setup discovery reads only bounded uv configuration and treats local packages as opaque", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-setup-inputs-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const read = pythonSetupInputReader(repo);
  for (const name of ["pip", "pip.py", "ruff", "pyproject.toml", "uv.toml"]) {
    assert.equal(read(name), undefined, name);
  }
  mkdirSync(join(repo, "ruff"));
  writeFileSync(join(repo, "pip.py"), "# local module\n");
  assert.equal(read("ruff"), null);
  assert.equal(read("pip.py"), null);
  for (const name of ["../uv.toml", "/pyproject.toml", "pip/../../setup.py", "pip\\setup.py"]) assert.equal(read(name), null, name);

  const project = '[project]\nname = "sample"\n';
  writeFileSync(join(repo, "pyproject.toml"), project);
  assert.equal(read("pyproject.toml"), project);
  writeFileSync(join(repo, "uv.toml"), " ".repeat(64 * 1024 + 1));
  assert.equal(read("uv.toml"), null);
  writeFileSync(join(repo, "MyPy"), "");
  assert.equal(pythonSetupInputReader(repo)("mypy"), null);
  writeFileSync(join(repo, "pip.abi3.so"), "");
  assert.equal(pythonSetupInputReader(repo)("pip"), null);
  if (process.platform !== "win32") {
    rmSync(join(repo, "uv.toml"));
    symlinkSync("pyproject.toml", join(repo, "uv.toml"));
    symlinkSync("absent", join(repo, "nox"));
    assert.equal(read("uv.toml"), null);
    assert.equal(read("nox"), null);
  }
});

test("session discovery reads bounded regular files and declines runner overrides", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-session-inputs-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const config = join(repo, "noxfile.py");
  const read = (env: NodeJS.ProcessEnv = {}) =>
    readPythonSessionFile(repo, "noxfile.py", { PATH: repo, PATHEXT: ".EXE;.CMD", ...env });
  writeFileSync(config, "import nox\n");
  assert.equal(read({ NOX_CURRENT_SESSION: "lint" }), "import nox\n");
  assert.equal(read({ NOXSESSION: "lint" }), undefined);
  assert.equal(read({ NOX_DEFAULT_VENV_BACKEND: "none" }), undefined);
  assert.equal(read({ PATH: undefined }), undefined);
  assert.equal(read({ PATH: undefined, Path: repo }), process.platform === "win32" ? "import nox\n" : undefined);
  assert.equal(read({ PATH: `.${delimiter}${repo}` }), undefined);
  for (const path of [`${delimiter}${repo}`, `${repo}${delimiter}${delimiter}${repo}`, `${repo}${delimiter}`]) {
    assert.equal(read({ PATH: path }), process.platform === "win32" ? "import nox\n" : undefined, path);
  }
  if (process.platform === "win32") {
    for (const path of ["", ";;", `bin;;${repo}`, `C:bin;${repo}`, `\\bin;${repo}`]) {
      assert.equal(read({ PATH: path }), undefined, path);
    }
    for (const ext of [undefined, "", ".EXE;;.CMD"]) assert.equal(read({ PATH: repo + ";", PATHEXT: ext }), undefined);
    for (const name of ["cmd.exe", "cmd.exe.com", "cmd.exe.exe", "nox.exe", "ruff.cmd", "mypy"]) {
      writeFileSync(join(repo, name), "");
      assert.equal(read({ PATH: repo + ";" }), undefined, name);
      rmSync(join(repo, name));
    }
  }
  for (const key of ["RUFF_OUTPUT_FILE", "RUFF_CACHE_DIR", "MYPY_CACHE_DIR", "MYPYPATH", "MYPY_TEST_PREFIX"]) {
    assert.equal(read({ [key]: "somewhere" }), undefined);
  }
  assert.equal(read({ RUFF_OUTPUT_FORMAT: "concise", MYPY_FORCE_COLOR: "0" }), "import nox\n");
  if (process.getuid && process.getuid() !== 0) {
    chmodSync(config, 0o000);
    try { assert.equal(read(), undefined); } finally { chmodSync(config, 0o600); }
  }
  writeFileSync(config, " ".repeat(64 * 1024 + 1));
  assert.equal(read(), undefined);
  rmSync(config);
  mkdirSync(config);
  assert.equal(read(), undefined);
  if (process.platform !== "win32") {
    rmSync(config, { recursive: true });
    writeFileSync(join(repo, "other.py"), "import nox\n");
    symlinkSync("other.py", config);
    assert.equal(read(), undefined);
    for (const plugin of ["toxfile.py", "☣.py"]) {
      assert.equal(readPythonSessionFile(repo, plugin), undefined);
      symlinkSync("missing.py", join(repo, plugin));
      assert.equal(readPythonSessionFile(repo, plugin), "");
    }
  }
});

test("tox accepts ordinary pyprojects and declines possible alternative configuration", { skip: process.platform === "win32" }, (t) => {
  const parent = mkdtempSync(join(tmpdir(), "diffci-tox-context-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repo = join(parent, "project");
  mkdirSync(repo);
  writeFileSync(join(repo, "tox.ini"), "[tox]\n");
  writeFileSync(join(repo, "pyproject.toml"), '[project]\nname = "sample"\n');
  const env = { HOME: parent, XDG_CONFIG_HOME: join(parent, "prefs"), PATH: repo };
  assert.equal(readPythonSessionFile(repo, "tox.ini", env), "[tox]\n");
  assert.equal(readPythonSessionFile(repo, "tox.ini", { ...env, TOX_OVERRIDE: "any" }), undefined);
  writeFileSync(join(parent, "pyproject.toml"), '[tool.tox]\nlegacy_tox_ini = "[tox]"\n');
  assert.equal(readPythonSessionFile(repo, "tox.ini", env), undefined);
  rmSync(join(parent, "pyproject.toml"));
  mkdirSync(join(env.XDG_CONFIG_HOME, "tox"), { recursive: true });
  writeFileSync(join(env.XDG_CONFIG_HOME, "tox/config.ini"), "[tox]\n");
  assert.equal(readPythonSessionFile(repo, "tox.ini", env), undefined);
});

test("Nox uses a fresh private bytecode cache for each execution and removes it afterwards", () => {
  const execute = () => withSessionEnvironment("nox -s lint", (env) => {
    assert.ok(env);
    assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
    assert.deepEqual(readdirSync(env.PYTHONPYCACHEPREFIX), []);
    return env.PYTHONPYCACHEPREFIX;
  });
  const one = execute();
  const two = execute();
  assert.ok(one && two);
  assert.notEqual(one, two);
  assert.equal(existsSync(one), false);
  assert.equal(existsSync(two), false);
  assert.equal(withSessionEnvironment("make lint", (env) => env), undefined);
});

test("a bare Nox command is handed off only when the checkout has no cached session", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-nox-handoff-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const cache = join(repo, "__pycache__");
  mkdirSync(cache);
  writeFileSync(join(cache, "other.cpython-312.pyc"), "");
  if (!process.env.PYTHONPYCACHEPREFIX) assert.equal(canHandOffNox(repo), true);
  writeFileSync(join(cache, "noxfile.cpython-312.pyc"), "");
  assert.equal(canHandOffNox(repo), false);
});
