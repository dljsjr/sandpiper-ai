import { type Node, parse } from 'acorn';
import { monitorApiSignature } from './monitor-api-docs.js';

/** API functions that return promises. */
const ASYNC_API = new Set(['exec', 'http', 'read', 'sleep', 'poll']);
const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);
const IMPLICIT_NAMES = new Set(['arguments', 'undefined', 'globalThis']);

export interface MonitorCheckResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

type AnyNode = Node & Record<string, unknown>;

function isNode(value: unknown): value is AnyNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function children(node: AnyNode): [string, AnyNode][] {
  const result: [string, AnyNode][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    if (isNode(value)) result.push([key, value]);
    else if (Array.isArray(value)) for (const item of value) if (isNode(item)) result.push([key, item]);
  }
  return result;
}

function teach(name: string): string {
  const signature = monitorApiSignature(name);
  return signature ? `\n${signature}` : '';
}

/**
 * Lint a monitor module against the known API, before it loads. Names are checked without block
 * scoping: any declaration anywhere makes a name known, so shadowing cannot cause a false rejection.
 */
export function checkMonitorScript(code: string, globals: ReadonlySet<string>): MonitorCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let program: AnyNode;
  try {
    program = parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true }) as unknown as AnyNode;
  } catch (error) {
    return { errors: [`Syntax error: ${error instanceof Error ? error.message : String(error)}`], warnings };
  }
  const line = (node: Node) => (node.loc ? `line ${node.loc.start.line}: ` : '');
  const declared = new Set<string>();
  const asyncFunctions = new Set<string>();
  const references: AnyNode[] = [];

  const declarePattern = (pattern: AnyNode | null | undefined, visitDefaults: (node: AnyNode) => void) => {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier':
        declared.add(pattern.name as string);
        return;
      case 'ObjectPattern':
        for (const property of pattern.properties as AnyNode[]) {
          if (property.type === 'RestElement') declarePattern(property.argument as AnyNode, visitDefaults);
          else {
            if (property.computed) visitDefaults(property.key as AnyNode);
            declarePattern(property.value as AnyNode, visitDefaults);
          }
        }
        return;
      case 'ArrayPattern':
        for (const element of pattern.elements as (AnyNode | null)[]) declarePattern(element, visitDefaults);
        return;
      case 'RestElement':
        declarePattern(pattern.argument as AnyNode, visitDefaults);
        return;
      case 'AssignmentPattern':
        declarePattern(pattern.left as AnyNode, visitDefaults);
        visitDefaults(pattern.right as AnyNode);
        return;
      default:
        // Member expressions in assignment patterns reference existing names.
        visitDefaults(pattern);
    }
  };

  const visit = (node: AnyNode, parent: AnyNode | undefined, key: string | undefined): void => {
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ImportExpression':
        errors.push(`${line(node)}monitors cannot import modules; the API is available as globals`);
        return;
      case 'ExportAllDeclaration':
        errors.push(`${line(node)}monitors cannot re-export modules`);
        return;
      case 'Identifier':
        if (isReference(parent, key)) references.push(node);
        return;
      case 'VariableDeclarator': {
        const init = node.init as AnyNode | null;
        if (
          (node.id as AnyNode).type === 'Identifier' &&
          init &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') &&
          init.async
        ) {
          asyncFunctions.add((node.id as AnyNode).name as string);
        }
        declarePattern(node.id as AnyNode, (child) => visit(child, node, 'init'));
        if (init) visit(init, node, 'init');
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const id = node.id as AnyNode | null;
        if (id) {
          declared.add(id.name as string);
          if (node.type === 'FunctionDeclaration' && node.async) asyncFunctions.add(id.name as string);
        }
        for (const param of node.params as AnyNode[]) declarePattern(param, (child) => visit(child, node, 'params'));
        visit(node.body as AnyNode, node, 'body');
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node.id) declared.add((node.id as AnyNode).name as string);
        if (node.superClass) visit(node.superClass as AnyNode, node, 'superClass');
        visit(node.body as AnyNode, node, 'body');
        return;
      case 'CatchClause':
        declarePattern(node.param as AnyNode | null, (child) => visit(child, node, 'param'));
        visit(node.body as AnyNode, node, 'body');
        return;
      case 'MemberExpression':
        checkPromiseMember(node);
        break;
      case 'ExpressionStatement':
        checkFloating(node);
        break;
    }
    for (const [childKey, child] of children(node)) visit(child, node, childKey);
  };

  const checkPromiseMember = (node: AnyNode) => {
    const object = node.object as AnyNode;
    const property = node.property as AnyNode;
    const name = !node.computed && property.type === 'Identifier' ? (property.name as string) : undefined;
    if (name && PROMISE_METHODS.has(name)) return;
    if (object.type === 'CallExpression') {
      const callee = object.callee as AnyNode;
      if (callee.type === 'Identifier' && ASYNC_API.has(callee.name as string)) {
        errors.push(
          `${line(node)}${callee.name}() returns a promise; await it first, as in (await ${callee.name}(…))${name ? `.${name}` : '[…]'}${teach(callee.name as string)}`,
        );
      }
    }
    if (
      object.type === 'MemberExpression' &&
      !object.computed &&
      (object.property as AnyNode).name === 'exit' &&
      name
    ) {
      warnings.push(`${line(node)}a spawned process's exit is a promise; use (await handle.exit).${name}`);
    }
  };

  const checkFloating = (node: AnyNode) => {
    const expression = node.expression as AnyNode;
    if (expression.type !== 'CallExpression') return;
    const callee = expression.callee as AnyNode;
    if (callee.type !== 'Identifier') return;
    const name = callee.name as string;
    if (ASYNC_API.has(name)) {
      warnings.push(
        `${line(node)}${name}() is not awaited; its result and errors are lost. Use await, or void ${name}(…) on purpose.`,
      );
    } else if (asyncFunctions.has(name)) {
      errors.push(`${line(node)}${name}() is async but not awaited; await it or return it`);
    }
  };

  // Collect async function names first so a call above its declaration is still checked.
  for (const statement of program.body as AnyNode[]) {
    if (statement.type === 'FunctionDeclaration' && statement.async && statement.id) {
      asyncFunctions.add((statement.id as AnyNode).name as string);
    }
  }
  visit(program, undefined, undefined);

  const unknown = new Set<string>();
  for (const reference of references) {
    const name = reference.name as string;
    if (declared.has(name) || globals.has(name) || IMPLICIT_NAMES.has(name) || unknown.has(name)) continue;
    unknown.add(name);
    errors.push(
      `${line(reference)}${name} is not defined in a monitor script. Node APIs such as require, process, and setTimeout are unavailable; see monitor_api.`,
    );
  }
  return { errors, warnings };
}

function isReference(parent: AnyNode | undefined, key: string | undefined): boolean {
  if (!parent) return true;
  switch (parent.type) {
    case 'UnaryExpression':
      // `typeof name` is the standard way to test for a name that may not exist.
      return parent.operator !== 'typeof';
    case 'MemberExpression':
      return key !== 'property' || Boolean(parent.computed);
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition':
      return key !== 'key' || Boolean(parent.computed);
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    case 'ExportSpecifier':
      return key === 'local';
    case 'MetaProperty':
      return false;
    default:
      return true;
  }
}
