import ts from 'typescript';

// Reviewed cases must pin the source template, offsets and primitive inputs in their manifest.
// This only authorizes a syntactic edit, never its numerical correctness or campaign acceptance.
export function permitsNumericExpression(
  original: string, proposed: string, scope: { start: number; end: number; inputs: readonly string[]; comparisons?: boolean },
): boolean {
  const { start, end, inputs } = scope;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > original.length) return false;
  const prefix = original.slice(0, start);
  const suffix = original.slice(end);
  const stop = proposed.length - suffix.length;
  if (stop <= start || !proposed.startsWith(prefix) || !proposed.endsWith(suffix)) return false;
  const expression = proposed.slice(start, stop);
  const characters = scope.comparisons ? /^[A-Za-z0-9_$+.*/%()<>?:= \t-]+$/ : /^[A-Za-z0-9_$+.*/%() \t-]+$/;
  if (expression.length > 256 || !characters.test(expression) || /\/\/|\/\*/.test(expression)) return false;
  const file = ts.createSourceFile('scope.js', `(${expression})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  // createSourceFile recovers from syntax errors, which is not acceptable for authorization.
  const diagnostics = (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (!Array.isArray(diagnostics) || diagnostics.length) return false;
  const [statement] = file.statements;
  if (file.statements.length !== 1 || !statement || !ts.isExpressionStatement(statement) ||
      !ts.isParenthesizedExpression(statement.expression)) return false;
  const binary = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
    ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken]);
  const comparisons = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
    ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
  function allowed(node: ts.Expression, depth: number): boolean {
    if (depth > 16 || node.getWidth(file) === 0) return false;
    if (ts.isIdentifier(node)) return inputs.includes(node.getText(file));
    if (ts.isNumericLiteral(node)) return Number.isFinite(Number(node.getText(file)));
    if (ts.isParenthesizedExpression(node)) return allowed(node.expression, depth + 1);
    if (ts.isPrefixUnaryExpression(node)) {
      return (node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken) && allowed(node.operand, depth + 1);
    }
    if (scope.comparisons && ts.isConditionalExpression(node)) {
      return allowed(node.condition, depth + 1) && allowed(node.whenTrue, depth + 1) && allowed(node.whenFalse, depth + 1);
    }
    return ts.isBinaryExpression(node) && (binary.has(node.operatorToken.kind) || scope.comparisons === true && comparisons.has(node.operatorToken.kind)) &&
      allowed(node.left, depth + 1) && allowed(node.right, depth + 1);
  }
  return allowed(statement.expression.expression, 0);
}
