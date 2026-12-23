import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { plain } from './local-campaign-cases.js';

const statistics = { checkout: 'm5-simple-statistics-8.0.0', revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47',
  url: 'https://github.com/simple-statistics/simple-statistics' };
const toolkit = { checkout: 'm8-es-toolkit-1.53.2', revision: '1913a7627a2995b095249d6b0b6453b900cdd4bc', url: 'https://github.com/toss/es-toolkit' };
const dayjs = { checkout: 'm8-dayjs-1.11.23', revision: '4549b8d03307891143e8a50d39fcdab1f16f77cf', url: 'https://github.com/iamkun/dayjs' };
const dayClosure = ['src/index.js', 'src/constant.js', 'src/utils.js', 'src/locale/en.js'];
export const hypotheses = [
  { ...statistics, id: 'harmonic-overflow', file: 'src/harmonic_mean.js', symbol: 'harmonicMean', kind: 'default',
    oracle: 'For equal positive inputs the harmonic mean equals the input.', knownRepair: 'simple-statistics-v2',
    check: 'for (const x of [1, 1e-300, 1e-308]) assert.equal(f([x,x]), x);',
    follow: 'assert.equal(f([2]), 2); assert.equal(f([Number.MIN_VALUE]), Number.MIN_VALUE);' },
  { ...statistics, id: 'sum-cancellation', file: 'src/sum.js', symbol: 'sum', kind: 'default',
    oracle: 'Exact integer accumulator after cancellation.',
    check: 'for (const x of sample) { const a = [2**55,x,-(2**55)]; assert.equal(f(a), Number(a.reduce((s,n)=>s+BigInt(n),0n))); }',
    follow: 'assert.equal(f([2**55,-(2**55),3]),3); assert.equal(f([-(2**55),-3,2**55]),-3);' },
  { ...toolkit, id: 'round-decimal-ties', file: 'src/math/round.ts', symbol: 'round', kind: 'named',
    oracle: 'Exact decimal thousandths to hundredths with ties toward positive infinity.',
    check: 'for (const n of [1004,1005,1006,...sample.map(x=>x*10+5)]) assert.equal(f(n/1000,2),Math.floor((n+5)/10)/100);',
    follow: 'assert.equal(f(1.004,2),1); assert.equal(f(1.015,2),1.02);' },
  { ...toolkit, id: 'chunk-partition', file: 'src/array/chunk.ts', symbol: 'chunk', kind: 'named',
    oracle: 'Independent slice partition including empty input and short final chunk.',
    check: 'for (const n of [1,2,7,128]) for(const x of [[],sample.slice(0,9),sample]) assert.deepEqual(f(x,n),Array.from({length:Math.ceil(x.length/n)},(_,i)=>x.slice(i*n,(i+1)*n)));',
    follow: 'assert.deepEqual(f([0,1,2],2),[[0,1],[2]]); assert.deepEqual(f([],2),[]);' },
  { ...toolkit, id: 'clamp-interval', file: 'src/math/clamp.ts', symbol: 'clamp', kind: 'named',
    oracle: 'Piecewise saturation at the closed interval endpoints.',
    check: 'for (const n of sample) { const x=f(n,-10,10); assert.equal(x,n < -10 ? -10 : n > 10 ? 10 : n); assert.equal(f(x,-10,10),x); }',
    follow: 'assert.equal(f(-11,-10,10),-10); assert.equal(f(10,-10,10),10);' },
  { ...dayjs, id: 'month-end', file: 'src/index.js', symbol: 'add', kind: 'dayjs', closure: dayClosure,
    oracle: 'Gregorian month addition clamps the day to the destination-month length.',
    check: 'for (const y of [1900,1999,2000,2004,2100]) for(const d of [28,29,30,31]) { const last=new Date(Date.UTC(y,2,0)).getUTCDate(); assert.equal(f(new Date(Date.UTC(y,0,d))).add(1,"month").valueOf(),Date.UTC(y,1,Math.min(last,d))); }',
    follow: 'assert.equal(f("2000-01-31").add(1,"month").format("YYYY-MM-DD"),"2000-02-29"); assert.equal(f("1900-01-31").add(1,"month").format("YYYY-MM-DD"),"1900-02-28");' },
  { ...dayjs, id: 'day-boundaries', file: 'src/index.js', symbol: 'startOf', kind: 'dayjs', closure: dayClosure,
    oracle: 'UTC civil-day boundaries matched against epoch arithmetic on either side of 1970.',
    check: 'for (const n of sample) { const t=n*123456777; const start=Math.floor(t/86400000)*86400000; assert.equal(f(t).startOf("day").valueOf(),start); assert.equal(f(t).endOf("day").valueOf(),start+86399999); }',
    follow: 'assert.equal(f(-1).startOf("day").valueOf(),-86400000); assert.equal(f(-1).endOf("day").valueOf(),-1);' },
  { ...dayjs, id: 'timestamp-roundtrip', file: 'src/index.js', symbol: 'toISOString', kind: 'dayjs', closure: dayClosure,
    oracle: 'ECMAScript Date is an independent timestamp/ISO reference.',
    check: 'for (const n of sample) { const d=new Date(n*123456777); assert.equal(f(d.toISOString()).toISOString(),d.toISOString()); }',
    follow: 'assert.equal(f("1969-12-31T23:59:59.999Z").valueOf(),-1); assert.equal(f("2000-02-29T00:00:00.001Z").toISOString(),"2000-02-29T00:00:00.001Z");' },
] as const;
export type Hypothesis = typeof hypotheses[number];

/** Read only explicitly reviewed files, verifying both the checkout and the Git object bytes. */
export type PinnedSubject = { checkout: string; revision: string; url: string; file: string; symbol: string;
  kind: 'default' | 'named' | 'dayjs'; closure?: readonly string[] };
export function pinnedSources(data: string, task: PinnedSubject, includeLicense = false) {
  const checkout = join(data, task.checkout);
  plain(checkout, true);
  plain(join(checkout, '.git'), true);
  const git = (args: string[]) => execFileSync('git', ['--no-replace-objects', '-C', checkout, ...args], { encoding: 'utf8', timeout: 10_000 });
  if (git(['rev-parse', 'HEAD']).trim() !== task.revision) throw new Error('Wrong pinned revision');
  if (includeLicense && task.symbol !== 'clamp') throw new Error('No reviewed repair license path');
  const paths = [...(task.closure ?? [task.file]), ...(includeLicense ? ['LICENSE'] : [])];
  const tree = new Map(git(['ls-tree', '-r', '-z', task.revision, '--', ...paths]).split('\0').flatMap(line => {
    const row = /^100644 blob ([a-f0-9]{40})\t([^\n]+)$/.exec(line);
    return row ? [[row[2], row[1]] as const] : [];
  }));
  const blob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return Object.fromEntries(paths.map(path => {
    let parent = checkout;
    for (const part of path.split('/').slice(0, -1)) { parent = join(parent, part); plain(parent, true); }
    const file = join(checkout, path);
    plain(file, false);
    const bytes = readFileSync(file);
    const source = bytes.toString('utf8').replaceAll('\r\n', '\n');
    if (!tree.has(path) || (blob(bytes) !== tree.get(path) && blob(Buffer.from(source)) !== tree.get(path))) throw new Error('Pinned source mismatch');
    // Day.js ships extensionless ESM imports for a bundler. Adapt only these four reviewed import specifiers in the copy.
    const staged = task.kind === 'dayjs' ? source.replace(/^(import .+ from '\.\/(?:constant|utils|locale\/en))'$/gm, "$1.js'") : source;
    return [path, staged];
  }));
}

export function generateTest(task: Hypothesis, follow = false) {
  return `import assert from 'node:assert/strict';
import test from 'node:test';
import ${task.kind === 'named' ? `{ ${task.symbol} as f }` : 'f'} from './${task.file}';
let seed = 0x697481;
const sample = Array.from({length: 64}, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16) % 401 - 200);
test('${task.id}${follow ? '-follow-up' : ''}', () => { ${follow ? task.follow : task.check} });
`;
}
