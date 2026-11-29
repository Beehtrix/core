// SPDX-License-Identifier: MIT
import { posix } from "node:path";
import ts from "typescript";

/**
 * Dispatch registries (2026-11-29, DentalPresence's D1 gateway).
 *
 * WHY. A registry module combines many handler modules into one object keyed by operation name:
 *
 *     export const gatewayOperations = Object.freeze({ ...billingOperations, ...listingOperations, ... });
 *
 * and callers pick a handler by that name at run time (`gatewayOperations["directory.listing-live.read"]`,
 * or a request whose body names the operation). Every test that boots the registry imports every handler
 * module, so file-level and export-level selection both pick every such test for a change to any handler.
 * In DentalPresence that was 86 of the 98 D1 route suites for a one-file change to the live listing
 * handler, and those suites were 89% of the time a narrowed local verification spent on tests.
 *
 * WHAT. A repository declares the registry (diffci.json `dispatchRegistries`). This module reads it: each
 * spread in the registry object is mapped to the module it is imported from (an entry), and each entry's
 * exported handler object to its operation names. Names are string, numeric or identifier keys, or a
 * computed `[NAME]` whose `NAME` is a top-level `const` holding a string literal, in the same file or in a
 * module it imports `NAME` from by a relative path (a shared contract module, one hop). Any key
 * it cannot read leaves that entry's names unknown, and an unknown entry is never narrowed
 * (ImpactAnalyzer.registryLevelTests decides what selects).
 */

export interface RegistryEntry {
  /** Repository path of the module a spread binding is imported from. */
  module: string;
  /** The binding the registry imports and spreads. */
  binding: string;
  /** Operation names of that binding, or undefined when they cannot all be read statically. */
  keys?: string[];
}

export interface DispatchRegistry {
  module: string;
  exportName: string;
  /** Entries in declaration order. Undefined with `error` when the registry's shape is not understood. */
  entries?: RegistryEntry[];
  error?: string;
}

function parse(path: string, source: string): ts.SourceFile {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** `Object.freeze(x)`, `(x)`, `x as const` and `x satisfies T` all evaluate to `x`'s object. */
function unwrap(expression: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
    else if (ts.isCallExpression(expression) && expression.arguments.length === 1 && ts.isPropertyAccessExpression(expression.expression)
      && ts.isIdentifier(expression.expression.expression) && expression.expression.expression.text === "Object" && expression.expression.name.text === "freeze") expression = expression.arguments[0]!;
    else return expression;
  }
}

/** Top-level `const NAME = <initializer>` declarations, exported or not. */
function topLevelConsts(file: ts.SourceFile): Map<string, ts.Expression> {
  const consts = new Map<string, ts.Expression>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) consts.set(declaration.name.text, declaration.initializer);
    }
  }
  return consts;
}

function isExported(statement: ts.Statement): boolean {
  return ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/** The object literal an exported `const name = ...` evaluates to, if it is one. */
function exportedObject(file: ts.SourceFile, name: string): ts.ObjectLiteralExpression | undefined {
  const exportedNames = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) if (element.name.text === name) exportedNames.add((element.propertyName ?? element.name).text);
    }
  }
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const local = declaration.name.text;
      if ((local === name && isExported(statement)) || exportedNames.has(local)) {
        const value = unwrap(declaration.initializer);
        return ts.isObjectLiteralExpression(value) ? value : undefined;
      }
    }
  }
  return undefined;
}

/** Names a file imports by name from a module: local name to specifier and exported name. Type-only imports are left out. */
function namedImports(file: ts.SourceFile): Map<string, { specifier: string; name: string }> {
  const imported = new Map<string, { specifier: string; name: string }>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      imported.set(element.name.text, { specifier: statement.moduleSpecifier.text, name: (element.propertyName ?? element.name).text });
    }
  }
  return imported;
}

/** The string an exported top-level `const name = "..."` holds in `source`, or undefined. */
export function exportedString(path: string, source: string, name: string): string | undefined {
  const file = parse(path, source);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !isExported(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name || !declaration.initializer) continue;
      const value = unwrap(declaration.initializer);
      return ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ? value.text : undefined;
    }
  }
  return undefined;
}

/** Every operation name an object literal defines, or undefined when one cannot be read. `importedString`
 * resolves a computed key's identifier the file imports rather than defines. */
export function objectKeys(object: ts.ObjectLiteralExpression, consts: ReadonlyMap<string, ts.Expression>, importedString: (local: string) => string | undefined = () => undefined): string[] | undefined {
  const keys: string[] = [];
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) return undefined;
    const name = property.name;
    if (!name) return undefined;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) { keys.push(name.text); continue; }
    if (ts.isComputedPropertyName(name)) {
      let expression: ts.Expression = name.expression;
      if (ts.isIdentifier(expression)) {
        const initializer = consts.get(expression.text);
        if (!initializer) {
          const value = importedString(expression.text);
          if (value === undefined) return undefined;
          keys.push(value);
          continue;
        }
        expression = unwrap(initializer);
      }
      if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) { keys.push(expression.text); continue; }
    }
    return undefined;
  }
  return keys;
}

/** Operation names of `binding` as exported by an entry module's source. `resolveImport` reads the string
 * an imported constant holds (relative specifiers only); without it, imported constants are unreadable. */
export function entryKeys(path: string, source: string, binding: string, resolveImport?: (specifier: string, name: string) => string | undefined): string[] | undefined {
  const file = parse(path, source);
  const object = exportedObject(file, binding);
  if (!object) return undefined;
  const imported = namedImports(file);
  return objectKeys(object, topLevelConsts(file), (local) => {
    const origin = imported.get(local);
    return origin && resolveImport && origin.specifier.startsWith(".") ? resolveImport(origin.specifier, origin.name) : undefined;
  });
}

/**
 * Reads a declared registry. `resolve` maps a relative module specifier written in `from` to the
 * repository path the dependency graph resolved it to (undefined when it did not).
 */
export function readDispatchRegistry(
  module: string,
  exportName: string,
  read: (path: string) => string | undefined,
  resolve: (from: string, specifier: string) => string | undefined,
): DispatchRegistry {
  const source = read(module);
  if (source === undefined) return { module, exportName, error: `${module} could not be read` };
  const file = parse(module, source);
  const object = exportedObject(file, exportName);
  if (!object) return { module, exportName, error: `${module} does not export \`${exportName}\` as an object literal` };
  const imported = namedImports(file);
  const entries: RegistryEntry[] = [];
  for (const property of object.properties) {
    // The registry's own keys belong to the registry module, which always selects every importer.
    if (!ts.isSpreadAssignment(property)) continue;
    const spread = unwrap(property.expression);
    if (!ts.isIdentifier(spread)) return { module, exportName, error: `${module} spreads an expression into \`${exportName}\` that is not an imported name` };
    const origin = imported.get(spread.text);
    if (!origin) return { module, exportName, error: `${module} spreads \`${spread.text}\`, which it does not import by name` };
    const target = origin.specifier.startsWith(".") ? resolve(module, origin.specifier) : undefined;
    if (!target) return { module, exportName, error: `${module} imports \`${spread.text}\` from ${origin.specifier}, which did not resolve to a repository file` };
    const entrySource = read(target);
    const fromContract = (specifier: string, name: string): string | undefined => {
      const contract = resolve(target, specifier);
      const contractSource = contract === undefined ? undefined : read(contract);
      return contract === undefined || contractSource === undefined ? undefined : exportedString(contract, contractSource, name);
    };
    entries.push({ module: target, binding: origin.name, keys: entrySource === undefined ? undefined : entryKeys(target, entrySource, origin.name, fromContract) });
  }
  return { module, exportName, entries };
}

/** Repository paths a relative specifier written in `from` may name, most specific first. */
export function specifierCandidates(from: string, specifier: string): string[] {
  const joined = posix.normalize(posix.join(posix.dirname(from), specifier));
  const stem = joined.replace(/\.(?:[cm]?js|jsx)$/, "");
  return [joined, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"].map((extension) => `${stem}${extension}`), `${joined}/index.ts`, `${joined}/index.js`];
}

/** Whether `content` names one of `keys` as a quoted string. */
export function namesAnyKey(content: string, keys: readonly string[]): boolean {
  return keys.some((key) => content.includes(`"${key}"`) || content.includes(`'${key}'`) || content.includes(`\`${key}\``));
}

/** Whether `content` uses a registry export as a whole: enumerating, spreading or iterating it, or indexing it
 * with a name computed at run time (`registry[name]` can reach any entry). */
export function usesWholeRegistry(content: string, exportName: string): boolean {
  const name = exportName.replace(/[$]/g, "\\$");
  return new RegExp(`Object\\.(?:keys|values|entries|getOwnPropertyNames|assign)\\(\\s*${name}\\b|\\.\\.\\.\\s*${name}\\b|\\b(?:in|of)\\s+${name}\\b|Reflect\\.ownKeys\\(\\s*${name}\\b|\\b${name}\\s*(?:\\?\\.)?\\[\\s*(?!["'\`])`).test(content);
}
