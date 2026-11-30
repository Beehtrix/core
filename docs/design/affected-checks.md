# Design: selecting affected checks, not just tests

Status: proposal (2026-10-28). Not implemented beyond what "First slice" below says.

## Why

DentalPresence evidence (2026-08 to 2026-10, `dentalpresence-ai-waste-evidence.md` §5d):

- 104 Cloudflare builds failed the repository gates (`npm run check` and the test suite) after a push
  whose local work had passed. Agents ran tests they picked themselves, or `tsc`, but rarely the full
  `check`.
- Example: `5e13bcd2` failed `scripts/check-architecture-boundaries.js` ("Google product API runtime
  coupling outside the frozen adapter boundary"). No test selection would have caught it, because it
  is not a test.
- On staging, `npm run check` took 9.9 build-hours, more than the whole test suite (9.4).

Test selection saves about 1.4% of build time there. Telling an agent, before it pushes, which
*checks* its change affects, and running those, targets the late failures directly.

## What a "check" is

Anything the repository's gate runs that is not the test script. In DentalPresence:

```
check = npm run typecheck && npm run lint && node scripts/run-parallel.mjs lint:wordpress \
        check:unused check:links check:social-utm check:routes check:cloudflare-api-shield \
        check:d1-sql validate:cloudflare
```

DiffCI already infers a task registry with `typecheck`, `lint` and `build` categories
(`src/research/baseline/registry.ts`), but only from fixed script names and coarse globs, and the
planner decides RUN/SKIP per task without ever looking inside a composite script.

## Model

1. **Discover the gate.** Read the scripts a gate runs: `check`, `lint`, `typecheck`, `validate*`,
   plus scripts named by the CI workflow steps that run before tests (`workflow-test-steps.ts`
   already parses those). Expand a composite (`a && b`, `npm run x`, `run-parallel x y`, `concurrently`)
   into leaf commands, reusing `testScriptClosure`'s script-name matching.

2. **Classify each leaf** into one of four input models:

   | Kind | Example | Inputs | Narrowing |
   |---|---|---|---|
   | Whole-program | `tsc --noEmit`, `vue-tsc` | every file in the tsconfig program, tsconfig, `@types/*`, lockfile | Skip only if no changed file is in the program and no config/dependency changed. Never narrowed to files. |
   | Per-file linter | `eslint "src/**/*.{ts,tsx}"`, `prettier --check`, `biome` | the glob; config files | Run on the changed files that match the glob; whole glob when lint config, plugins or the lockfile changed. |
   | Repository script | `node scripts/check-architecture-boundaries.js` | the script, its import closure, and whatever it reads from disk | Run if the change touches the script, its graph closure, or a path the script names (see 3). |
   | Unknown | `bash ops/validate.sh`, a binary | unknown | Always run. |

3. **Who does a repository script read?** This is the inverse of the reference resolver that already
   exists (`src/repo/file-references.ts`): instead of "which files name the changed path", ask "which
   paths does this check script name". A script that names `"src"` (as `sourceFiles(path.join(root,
   "src"))` does) reads everything under `src/`. A script that reads `package.json` is affected by a
   dependency change. A script whose reads cannot be determined (path built from variables, walks
   `root` with no directory name) is treated as reading everything: fail closed, as with tests.

   For `check-architecture-boundaries.js`: it names `src` and `package.json`, so the `5e13bcd2` change
   to `src/lib/index/places-budget.ts` selects it. A docs-only change does not.

4. **Output** one ordered list per change, cheapest first, each with the exact command and the reason:

   ```json
   "checks": [
     { "id": "lint", "command": "npx eslint src/lib/index/places-budget.ts", "reason": "1 changed file matches the lint glob" },
     { "id": "check-architecture-boundaries", "command": "node scripts/check-architecture-boundaries.js", "reason": "reads src/" },
     { "id": "typecheck", "command": "npm run typecheck", "reason": "changed TypeScript in the program" }
   ],
   "skipped_checks": [ { "id": "check:links", "reason": "reads docs/ and site/ only" } ]
   ```

   `diffci verify --changed` runs the selected checks before the selected tests, and the pre-push
   hook (`diffci init`, see `docs/agent-installation.md`) makes that the default path before a
   push.

## Safety rules

- Required CI stays authoritative. Selected checks are a pre-push filter, never a replacement for the
  gate in CI.
- A global signal that already forces the full test suite (unresolved config, lockfile with a
  tooling package, workflow that runs tests) also forces every check.
- A check whose leaf command is not understood always runs.
- Per-file linting is only narrowed for rules that are file-local. Type-aware ESLint rules
  (`parserOptions.project`) and import-cycle rules are whole-program; when the config enables them,
  lint is treated as whole-program.

## How to measure it

Replay DentalPresence's 104 gate failures (Cloudflare build logs give the failing stage): for each
pushed commit, compute the affected checks and record whether the failing check was in the set. The
target is 100% recall on those 104 with a median selected-check time well under the 88-second full
`check`.

## First slice (smallest useful step)

1. Expand the `check` script into leaf commands and report them in `diffci_select_tests` output as
   `checks` with reason "always run (not yet narrowed)". This alone puts the exact gate in front of
   agents, which is what the 104 failures lacked.
2. Narrow per-file lint to the changed files.
3. Add the repository-script rule from step 3.

Typecheck narrowing is deliberately last: `tsc --incremental` is usually the better tool.

## Python checks (2026-11-18)

A Python repository has no `package.json` gate, so it had no checks at all. A sweep of public CI history
found PRs red only on a Python type check: in langgenius/dify, 4 of 28 red PRs failed only in
`make type-check-core` (pyrefly), each on a file the PR changed. `src/planner/python-checks.ts` now reads
the Python checks a GitHub Actions workflow runs:

- `make [-C dir] <target>` for a check-named target the Makefile defines, unless its recipe rewrites
  files (`--fix`, `ruff format` without `--check`);
- direct `mypy`, `pyright`, `basedpyright`, `pyrefly check`, `ruff check` and `ruff format --check`
  calls, optionally behind `uv run`, `poetry run`, `pdm run`, `hatch run`, `pipenv run` or `python -m`.

Anything not read with certainty adds nothing. A Python-only check (a direct call, or a target whose
recipe only calls Python tools, directly or through a repository script) is skipped when no Python file,
Python configuration, the Makefile or one of its scripts, or a workflow changed. Every other check runs
as written. The CLI skips a check whose program is not installed and says so: CI still runs it.

### Named tox environments and nox sessions

A single root-level Actions command such as `tox -e lint,type` or `nox -s lint types` can contribute
one check. Discovery reads the root `tox.ini` or `noxfile.py` as text. Verification runs the original
command when every selected name resolves and every command in its body is understood.

- Tox environments must skip installing the project and explicitly allow the external check tools.
  A named section can inherit commands from `[testenv]`.
- Nox sessions use `@nox.session(python=False)` or `@nox.session(venv_backend="none")`. The complete
  module must consist of `import nox` and literal session definitions using only `session.run(...)`.
- Supported commands are `ruff format --check`, `ruff check --no-fix --no-fix-only` and
  `mypy --config-file= src` with literal paths. The empty mypy config disables config-driven plugins
  and report writers. Ruff accepts `--isolated`. Without it, Ruff can check extra file extensions, so
  its session runs on any change. Even isolated checks run on ignore-file changes and when Git cannot
  rule out symlinked inputs.

A job on a literal GitHub-hosted Ubuntu, macOS or Windows runner can check out the current revision,
set up Python tools and then run a supported session. DiffCI reads the steps in order. It runs only
the named session, using tools already installed locally. Hosted CI still performs its own setup
and checks the versions it installed.

| Preceding step | Supported forms |
| --- | --- |
| `actions/checkout` | No inputs, or literal `fetch-depth` and `persist-credentials`. An empty `ref` selects the default revision. A different ref, repository, path or sparse checkout leaves the session to CI. |
| `actions/setup-python` | A single string `python-version` such as `'3.12'` or `'3.12.1'`, optionally with `cache: pip`. Quote a two-part version so YAML preserves its digits. |
| `astral-sh/setup-uv` | An explicit three-part version such as `'0.12.22'`, optionally with a Boolean `enable-cache`. |
| Install tools | `pip install`, `python -m pip install` and `uv pip install --system` with bare names from `tox`, `tox-uv`, `nox`, `black`, `ruff`, `mypy`, `pyright`, `basedpyright` and `pyrefly`. `uv tool install` takes one name. Both pip forms also accept `--upgrade pip`. Every line in a multiline installer step must qualify or be a whole-line `#` comment. |

Setup actions accept major or three-part release tags and the recorded commit pins for checkout v4.4.0,
setup-python v5.6.0 and setup-uv v5.4.2. The earlier checkout-only form still accepts an input-free
major tag or full SHA. An unknown step keeps subsequent sessions in that job with CI.

Installers must run unconditionally at the repository root in the default shell. Requirements files,
extras, local packages or pip modules, custom actions, expressions and other options leave the
session to CI. For `uv pip`, DiffCI also needs to rule out project-specific uv settings: `uv.toml`
may contain only comments, and `pyproject.toml` may mention uv in values such as a description or
dependency but not as a key or table name.
An installer package name does not add a supported tool to a session body.

With a static session body, the synthetic fixtures for both workflows now contribute their named check.
The two real projects still have configuration outside that subset.

- mykrok's `misc` job sets up Python and installs `tox tox-uv` before `tox -e lint,type`.
  Its selected environments also install the project's `.[devel]` dependencies.
  [Workflow](https://github.com/mykrok/mykrok/blob/dbf46845f0dca094f060a094dccee6eea33ce03f/.github/workflows/ci.yml#L45-L59) · [tox.ini](https://github.com/mykrok/mykrok/blob/dbf46845f0dca094f060a094dccee6eea33ce03f/tox.ini#L17-L25)
- google-ads-mcp's `lint` job sets up Python, upgrades pip and installs `black nox` before
  `nox -s lint`. Its session calls a Python helper that builds the Black command at runtime.
  [Workflow](https://github.com/googleads/google-ads-mcp/blob/44ca7770519362c8f334875477e1ceb499f8d2dd/.github/workflows/ci.yml#L13-L26) · [noxfile.py](https://github.com/googleads/google-ads-mcp/blob/44ca7770519362c8f334875477e1ceb499f8d2dd/noxfile.py#L42-L71)

Conditional steps, changed working directories, environment overrides, dependencies, hooks and
dynamic declarations leave the session to CI. The CLI also leaves tox to CI on Windows, where it
cannot establish which user configuration the runner will load. Existing test selection and full-suite
fallback apply independently of these checks.
