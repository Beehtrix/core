// SPDX-License-Identifier: MIT

// Pinned releases used by the example workflows or the corresponding setup action.
// Other commit IDs need evidence about the action they identify.
const RELEASE_PINS = new Map([
  ["actions/checkout", "11d5960a326750d5838078e36cf38b85af677262"], // v4.4.0
  ["actions/setup-python", "a26af69be951a213d495a4c3e4e4022e16d87065"], // v5.6.0
  ["astral-sh/setup-uv", "d4b2f3b6ecc6e67c4457f6d3e41ec42d3d0fcb86"], // v5.4.2
]);

function literalBoolean(value: unknown): boolean {
  return value === true || value === false || value === "true" || value === "false";
}

/** The checkout must still contain this revision at its default path. Version-file,
 * alternate download, environment activation and unknown inputs stay with CI. */
export function sessionSetupAction(uses: unknown, inputs: unknown): boolean {
  if (typeof uses !== "string") return false;
  const ref = /^(actions\/checkout|actions\/setup-python|astral-sh\/setup-uv)@(v[1-9]\d*(?:\.\d+\.\d+)?|[a-f0-9]{40})$/.exec(uses);
  if (!ref || (!ref[2].startsWith("v") && ref[2] !== RELEASE_PINS.get(ref[1]))) return false;
  if (inputs === undefined) return ref[1] === "actions/checkout";
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return false;
  const options = inputs as Record<string, unknown>;
  const entries = Object.entries(options);
  if (ref[1] === "actions/checkout") {
    return entries.every(([key, value]) => {
      if (key === "ref") return value === "";
      if (key === "persist-credentials") return literalBoolean(value);
      return key === "fetch-depth" && (typeof value === "string" || typeof value === "number")
        && /^(?:0|[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value));
    });
  }
  if (ref[1] === "actions/setup-python") {
    const version = options["python-version"];
    return typeof version === "string" && /^3\.\d+(?:\.\d+)?$/.test(version)
      && entries.every(([key, value]) => key === "python-version" || (key === "cache" && value === "pip"));
  }
  return typeof options.version === "string" && /^\d+\.\d+\.\d+$/.test(options.version)
    && entries.every(([key, value]) => key === "version" || (key === "enable-cache" && literalBoolean(value)));
}

const INSTALLERS = [
  ["pip install ", "pip"], ["python -m pip install ", "python-pip"],
  ["uv tool install ", "uv-tool"], ["uv pip install --system ", "uv-pip"],
] as const;
const PACKAGES = new Set(["tox", "tox-uv", "nox", "black", "ruff", "mypy", "pyright", "basedpyright", "pyrefly"]);

type ReadSetupInput = (file: string) => string | null | undefined;
const COMMENT_OR_EMPTY = /^[ \t]*(?:#[\t\x20-\x7e]*)?$/;

function setupInputsAreKnown(kind: typeof INSTALLERS[number][1], packages: readonly string[], read: ReadSetupInput): boolean {
  // Bare package arguments may refer to a local project. Python -m also searches
  // the current directory for its pip module. The reader reports directories too.
  if (packages.some((name) => read(name) !== undefined)) return false;
  if (kind === "python-pip" && ["pip", "pip.py", "pip.pyc", "pip.pyw"].some((name) => read(name) !== undefined)) return false;
  // Only uv pip consults the checkout's uv installer settings.
  if (kind !== "uv-pip") return true;
  const uv = read("uv.toml");
  const project = read("pyproject.toml");
  if (uv === null || project === null) return false;
  if (uv !== undefined) {
    if (uv.length > 64 * 1024) return false;
    if (!uv.replace(/\r\n/g, "\n").split("\n").every((line) => COMMENT_OR_EMPTY.test(line))) return false;
  }
  return project === undefined || (project.length <= 64 * 1024 && !/\\|[^\t\n\x20-\x7e]/.test(project)
    && !project.replace(/\r\n/g, "\n").split("\n").some(mayNameUvKey));
}

/** Without escapes or non-ASCII text, a `uv` key appears literally: in a table header, at
 * the start of a key or dotted key, or after `{`, `,` or `.` in an inline table. Prose such
 * as `description = "Built with uv"` names no key. Lines inside multiline strings are also
 * checked, which can only keep more sessions with CI. */
function mayNameUvKey(line: string): boolean {
  const text = line.trim();
  if (text.startsWith("[")) return /\buv\b/.test(text);
  return /(?:^|[{,.])[ \t]*(?:"uv"|'uv'|uv)[ \t]*[=.]/.test(text);
}

/** Every line must be an ordinary installer or a whole-line comment, which both Bash and
 * PowerShell ignore. None becomes a local check. */
export function sessionInstallBlock(block: string, read: ReadSetupInput | undefined): boolean {
  if (!read || /[^\t\n\x20-\x7e]/.test(block)) return false;
  const lines = block.split("\n").map((line) => line.trim().replace(/[ \t]+/g, " ")).filter((line) => line && !line.startsWith("#"));
  return lines.length > 0 && lines.every((line) => {
    const installer = INSTALLERS.find(([prefix]) => line.startsWith(prefix));
    if (!installer) return false;
    const [prefix, kind] = installer;
    const args = line.slice(prefix.length);
    if ((kind === "pip" || kind === "python-pip") && args === "--upgrade pip") {
      return setupInputsAreKnown(kind, ["pip"], read);
    }
    const packages = args.split(" ");
    return (kind !== "uv-tool" || packages.length === 1) && packages.every((name) => PACKAGES.has(name))
      && setupInputsAreKnown(kind, packages, read);
  });
}
