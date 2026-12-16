import ts from 'typescript';
import {
  AdapterV3ToolSchema,
  parse,
} from '../packages/adapter-sdk/dist/index.js';

// Read literal metadata from source without evaluating any adapter code.
function literal(node: ts.Expression): unknown {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(
      node.properties.map((p) => {
        if (
          !ts.isPropertyAssignment(p) ||
          !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        )
          throw new Error('Use literal metadata');
        return [p.name.text, literal(p.initializer)];
      }),
    );
  throw new Error('Use literal metadata');
}

export function definitions(source: string) {
  const file = ts.createSourceFile(
    'adapter.js',
    source,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.JS,
  );
  const declarations = [];
  for (const statement of file.statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isCallExpression(statement.expression)
    )
      continue;
    const call = statement.expression;
    if (call.expression.getText(file) !== 'defineTool') continue;
    const tool = call.arguments[0];
    if (
      !tool ||
      call.arguments.length !== 1 ||
      !ts.isObjectLiteralExpression(tool)
    )
      throw new Error('Invalid tool');
    const fields: Record<string, unknown> = {};
    let handler = false;
    for (const p of tool.properties) {
      if (!p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
        throw new Error('Invalid tool property');
      const key = p.name.text;
      if (key === 'execute') {
        if (
          handler ||
          !(ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p))
        )
          throw new Error('Invalid handler');
        handler = true;
      } else {
        if (!ts.isPropertyAssignment(p) || key in fields)
          throw new Error('Invalid metadata');
        fields[key] = literal(p.initializer);
      }
    }
    if (!handler) throw new Error('Missing handler');
    declarations.push(parse(AdapterV3ToolSchema, fields));
  }
  return declarations;
}
