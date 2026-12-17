// Reads the module specifiers a TypeScript file imports, from the syntax tree, so comments and
// strings cannot hide or fake an import.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

/**
 * Reads the text of a string-like literal node.
 * @param {ts.Node | undefined} node - The node to read.
 * @returns {string | null} The text, or null when the node is not a literal.
 */
function literalText(node) {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node.text;
  return null;
}

/**
 * Whether a call expression is `import(...)` or `require(...)`.
 * @param {ts.Node} node - The node to inspect.
 * @returns {boolean} True for a dynamic import or a require call.
 */
function isLoadCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require');
}

/**
 * Reads a module specifier from an AST node, when the node imports or exports one.
 * @param {ts.Node} node - The node to inspect.
 * @returns {{spec: string | null} | null} The specifier (null when it is not a literal), or null for other nodes.
 */
function moduleReference(node) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
    return { spec: literalText(node.moduleSpecifier) };
  }
  if (ts.isImportTypeNode(node)) {
    return { spec: ts.isLiteralTypeNode(node.argument) ? literalText(node.argument.literal) : null };
  }
  return isLoadCall(node) ? { spec: literalText(node.arguments[0]) } : null;
}

/**
 * Collects every module specifier a file imports, exports from or requires.
 * @param {string} file - The file path.
 * @returns {Array<string | null>} The specifiers; null marks an import that is not a literal.
 */
export function importsOf(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    const ref = moduleReference(node);
    if (ref) found.push(ref.spec);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
