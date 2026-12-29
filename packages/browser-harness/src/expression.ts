import { parseExpressionAt, type Node } from 'acorn';

// Expressions are interpreted on inert snapshot data. No eval, Function, DOM,
// host objects, assignments, loops or property access through prototypes.
export function projection(source: string, page: object): string {
  if (!source.trim() || source.length > 1600) throw new Error('invalid expression');
  const node = parseExpressionAt(source, 0, { ecmaVersion: 2022 });
  if (source.slice(node.end).trim()) throw new Error('unexpected suffix');
  let fuel = 3200;
  const invalid = (): never => {
    throw new Error('unsupported expression');
  };
  const literal = (v: unknown) =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null;
  const run = (ast: Node, variables = new Map<string, unknown>([['page', page]]), depth = 0): unknown => {
    if (--fuel < 0 || depth > 20) return invalid();
    const child = (n: Node) => run(n, variables, depth + 1);
    const value = ast as import('acorn').Expression;
    switch (value.type) {
      case 'Identifier':
        return variables.has(value.name) ? variables.get(value.name) : invalid();
      case 'Literal':
        return literal(value.value) ? value.value : invalid();
      case 'MemberExpression': {
        const target = child(value.object);
        const key = value.computed
          ? child(value.property)
          : value.property.type === 'Identifier'
            ? value.property.name
            : invalid();
        if (typeof key !== 'string' && typeof key !== 'number') return invalid();
        if (
          target == null ||
          !Object.hasOwn(target, key) ||
          ['__proto__', 'constructor', 'prototype'].includes(String(key))
        )
          return invalid();
        return Reflect.get(Object(target), key);
      }
      case 'UnaryExpression':
        if (value.operator === '!') return !child(value.argument);
        return invalid();
      case 'LogicalExpression': {
        const x = child(value.left);
        if (value.operator === '&&') return x && child(value.right);
        if (value.operator === '||') return x || child(value.right);
        return x ?? child(value.right);
      }
      case 'BinaryExpression': {
        const a = child(value.left),
          b = child(value.right);
        if (!literal(a) || !literal(b)) return invalid();
        if (value.operator === '===') return a === b;
        if (value.operator === '!==') return a !== b;
        if (typeof a !== 'number' || typeof b !== 'number') return invalid();
        switch (value.operator) {
          case '>':
            return a > b;
          case '>=':
            return a >= b;
          case '<':
            return a < b;
          case '<=':
            return a <= b;
          default:
            return invalid();
        }
      }
      case 'CallExpression': {
        if (
          value.callee.type !== 'MemberExpression' ||
          value.callee.computed ||
          value.callee.property.type !== 'Identifier'
        )
          return invalid();
        const data = child(value.callee.object);
        const method = value.callee.property.name;
        const args = value.arguments;
        if (typeof data === 'string') {
          if (method === 'trim' && !args.length) return data.trim();
          if (method === 'toLowerCase' && !args.length) return data.toLowerCase();
          if (args.length === 1) {
            const text = child(args[0]);
            if (typeof text !== 'string') return invalid();
            if (method === 'includes') return data.includes(text);
            if (method === 'startsWith') return data.startsWith(text);
            if (method === 'endsWith') return data.endsWith(text);
          }
        }
        if (!Array.isArray(data) || data.length > 200) return invalid();
        if (method === 'slice' && args.length <= 2) {
          const indexes = args.map(child);
          if (!indexes.every(Number.isInteger)) return invalid();
          return data.slice(...(indexes as number[]));
        }
        if (method === 'join' && args.length === 1 && data.every(literal)) {
          const delimiter = child(args[0]);
          if (typeof delimiter !== 'string' || delimiter.length > 10) return invalid();
          return data.join(delimiter).slice(0, 6000);
        }
        const cb = args[0];
        if (
          args.length !== 1 ||
          cb.type !== 'ArrowFunctionExpression' ||
          cb.async ||
          cb.params.length !== 1 ||
          cb.params[0].type !== 'Identifier'
        )
          return invalid();
        const param = cb.params[0].name;
        const apply = (v: unknown) => run(cb.body, new Map(variables).set(param, v), depth + 1);
        if (method === 'filter') return data.filter(apply);
        if (method === 'some') return data.some(apply);
        if (method === 'every') return data.every(apply);
        if (method === 'find') return data.find(apply) ?? null;
        if (method === 'map')
          return data.map((v) => {
            const item = apply(v);
            return literal(item) ? item : invalid();
          });
        return invalid();
      }
      default:
        return invalid();
    }
  };
  return JSON.stringify(run(node)).slice(0, 6000);
}
