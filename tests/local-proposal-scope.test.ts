import assert from 'node:assert/strict';
import test from 'node:test';
import { permitsNumericExpression } from '../src/local-expression-scope.js';
import { rejectedProposalAudit } from '../src/local-proposal-audit.js';

const prefix = 'export function average(a, b) {\n  return ';
const suffix = ';\n}\n';
const original = `${prefix}a + b${suffix}`;
const scope = { start: prefix.length, end: prefix.length + 'a + b'.length, inputs: ['a', 'b'] };
const inScope = (expression: string) => permitsNumericExpression(original, `${prefix}${expression}${suffix}`, scope);

test('offline scope permits different arithmetic implementations, without certifying correctness', () => {
  assert(inScope('(a + b) / 2'));
  assert(inScope('a / 2 + b / 2'));
  assert(inScope('a - b')); // A separate independent test must reject this wrong result.
});

test('offline scope rejects changes outside the span, malformed syntax and added capabilities', () => {
  assert(!permitsNumericExpression(original, original.replace('average', 'renamed'), scope));
  assert(!permitsNumericExpression(original, `${original}export default average;`, scope));
  for (const expression of ['(a + b', 'a +', 'a++', 'a ** b', 'a.constructor', 'a(b)', 'process.exit(0)',
    'a / 2; b', 'a /* hidden */ + b', 'a // comment', 'a = b', 'missing + 2', 'a\nb']) {
    assert(!inScope(expression), expression);
  }
});

test('audit retains safe rejected text but never saves matching credentials or oversized input', () => {
  const safe = 'return a + b;';
  const retained = rejectedProposalAudit(safe, []);
  assert('text' in retained);
  assert.equal(retained.text, safe);
  for (const [source, known] of [
    ['const password = "test-only-value";', []], ['Authorization: Bearer abcdefghijklmn', []],
    ['return "fixture-credential";', ['fixture-credential']], ['/* dev@example.test */', []],
    ['-----BEGIN PRIVATE KEY-----', []], ['return 1;\u202e', []], ['x'.repeat(25 * 1024), []],
  ] as const) {
    const audit = rejectedProposalAudit(source, known);
    assert(!('text' in audit));
    assert.match(audit.sha256, /^[a-f0-9]{64}$/);
  }
});
