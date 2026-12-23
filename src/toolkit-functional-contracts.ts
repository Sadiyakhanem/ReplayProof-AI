export const toolkitTarget = {
  checkout: 'm8-es-toolkit-1.53.2', revision: '1913a7627a2995b095249d6b0b6453b900cdd4bc',
  url: 'https://github.com/toss/es-toolkit', license: 'MIT',
} as const;

// Each entry tests a composed documented behavior absent from the corresponding individual API specs.
// `n` selects a distinct bounded fixture for a focused confirmation, never a second passing run.
type Requirement = { id: string; behavior: string; body: string };
const check = (id: string, behavior: string, body: string): Requirement => ({ id, behavior, body });
export const toolkitWorkload = [
  { id: 'array-selection', modules: ['array/difference', 'array/intersection', 'array/partition'], support: [], checks: [
    check('inventory-reconciliation', 'Restore selected quantities from the ordered common and missing inventory groups.',
      `const items = [n, n+4, n, n+6]; const catalog = [n+6,n];
       assert.deepEqual(intersection(items,catalog), [n,n,n+6]); assert.deepEqual(difference(items,catalog), [n+4]);`),
    check('partition-filter-agreement', 'Partition by membership into two stable lists that agree with explicit selections.',
      `const rows = [n+3,n+8,n+5,n+8,n+9]; const wanted = [n+8,n+9];
       assert.deepEqual(partition(rows, x => wanted.includes(x)), [[n+8,n+8,n+9],[n+3,n+5]]);
       assert.deepEqual(partition(rows, x => wanted.includes(x)), [intersection(rows,wanted),difference(rows,wanted)]);`),
    check('staged-deny-lists', 'Sequential exclusions are equivalent to a combined deny list without modifying the input.',
      `const rows = [n+1,n+4,n+7,n+4,n+9]; const a = [n+4,n+7], b = [n+7,n+9];
       assert.deepEqual(difference(difference(rows,a),b), [n+1]); assert.deepEqual(difference(rows,[...a,...b]),[n+1]);
       assert.deepEqual(rows,[n+1,n+4,n+7,n+4,n+9]);`),
  ] },
  { id: 'array-records', modules: ['array/groupBy', 'array/keyBy', 'array/zip', 'array/unzip'], support: [], checks: [
    check('latest-record-by-group', 'Indexes select the final value for each key without changing the original grouping order.',
      `const rows = [{id:n,v:1},{id:n+1,v:7},{id:n,v:2}]; const grouped=groupBy(rows,x=>x.id); const indexed=keyBy(rows,x=>x.id);
       assert.deepEqual(grouped[n].map(x=>x.v),[1,2]); assert.equal(indexed[n].v,2); assert.equal(indexed[n+1].v,7);`),
    check('table-column-roundtrip', 'Zipping equal-width columns and unzipping rows preserves positional alignment and duplicate values.',
      `const ids=[n,n+4,n+4], labels=['x','y','z'], values=[null,false,true]; const rows=zip(ids,labels,values);
       assert.deepEqual(rows,[[n,'x',null],[n+4,'y',false],[n+4,'z',true]]); assert.deepEqual(unzip(rows),[ids,labels,values]);`),
    check('grouped-column-pairs', 'Grouping zipped records keeps payloads in the original order within each key.',
      `const rows=zip([n+1,n,n+1],['first','second','third']); const grouped=groupBy(rows, row=>row[0]);
       assert.deepEqual(unzip(grouped[n+1]),[[n+1,n+1],['first','third']]);`),
  ] },
  { id: 'object-projection', modules: ['object/pick', 'object/omit', 'object/mapValues'], support: [], checks: [
    check('redact-then-transform', 'Omitting private fields before mapping exposes only selected values to the mapper.',
      `const row={price:n, fee:n+2, memo:'demo'}; const seen=[];
       assert.deepEqual(mapValues(omit(row,['memo']), (value,key)=>{seen.push(key);return value*2}),{price:n*2,fee:(n+2)*2});
       assert.deepEqual(seen.sort(),['fee','price']); assert.equal(row.memo,'demo');`),
    check('picking-commutes-with-pure-map', 'A value-only transform gives the same result before or after selecting fields.',
      `const row={one:n,two:n+3,three:n+5}; const transform=value=>value-2;
       assert.deepEqual(mapValues(pick(row,['three','one']),transform),{one:n-2,three:n+3});
       assert.deepEqual(pick(mapValues(row,transform),['three','one']),{one:n-2,three:n+3});`),
    check('scoped-second-projection', 'Repeated projections use the remaining own keys and omit absent fields.',
      `const row={alpha:n,beta:n+1,gamma:n+2}; const projected=pick(omit(row,['beta']),['beta','gamma','absent']);
       assert.deepEqual(projected,{gamma:n+2}); assert.deepEqual(Object.keys(row),['alpha','beta','gamma']);`),
  ] },
  { id: 'numeric-series', modules: ['math/range', 'math/rangeRight', 'math/sum', 'math/mean'], support: [], checks: [
    check('series-total', 'A stepped half-open range has the exact total of its bounded integer series.',
      `const seq=range(n,n+10,3); assert.deepEqual(seq,[n,n+3,n+6,n+9]); assert.equal(sum(seq),4*n+18);`),
    check('reverse-series-center', 'Reversing a stepped range preserves its mean at the midpoint of its included endpoints.',
      `const seq=rangeRight(n,n+15,4); assert.deepEqual(seq,[n+12,n+8,n+4,n]); assert.equal(mean(seq),n+6);`),
    check('series-adjacent-windows', 'Adjacent aligned half-open ranges join without a duplicated boundary.',
      `const left=range(n-3,n+3,2), right=range(n+3,n+8,2); assert.deepEqual([...left,...right],[n-3,n-1,n+1,n+3,n+5,n+7]);
       assert.equal(sum([...left,...right]),6*n+12);`),
  ] },
  { id: 'text-normalization', modules: ['string/camelCase', 'string/snakeCase', 'string/kebabCase'],
    support: ['string/capitalize', 'string/words'], checks: [
    check('slug-to-field-name', 'A normalized slug converts to the same field name as its ordinary space-delimited input.',
      `const input=n===3?'light blue tile':'warm red coat'; const field=n===3?'lightBlueTile':'warmRedCoat';
       assert.equal(camelCase(kebabCase(input)),field); assert.equal(camelCase(input),field);`),
    check('mixed-delimiter-canonicalization', 'Repeated conversion between underscore and hyphen naming preserves the word boundaries.',
      `const input=n===3?'north-east_shop':'west-coast_station'; const expected=n===3?'north-east-shop':'west-coast-station';
       assert.equal(kebabCase(snakeCase(kebabCase(input))),expected);`),
    check('camel-to-column-key', 'A converted camel-case field yields the same snake-case column key as the original words.',
      `const input=n===3?'paint finish':'fabric colour'; const expected=n===3?'paint_finish':'fabric_colour';
       assert.equal(snakeCase(camelCase(input)),expected); assert.equal(snakeCase(input),expected);`),
  ] },
  { id: 'map-pipelines', modules: ['map/filter', 'map/mapValues', 'map/reduce'], support: [], checks: [
    check('filter-before-keyed-map', 'A keyed map transform sees selected entries in insertion order and leaves the source intact.',
      `const a={code:'alpha'},b={code:'beta'},c={code:'gamma'}; const src=new Map([[b,n],[a,n+4],[c,n+2]]); const visited=[];
       const result=mapValues(filter(src,x=>x>n),(x,k)=>{visited.push(k);return k.code+':'+x});
       assert.deepEqual([...result],[[a,'alpha:'+(n+4)],[c,'gamma:'+(n+2)]]); assert.deepEqual(visited,[a,c]); assert.equal(src.size,3);`),
    check('mapped-entry-reduction', 'Mapped entries preserve keys for an ordered reducer with an explicit accumulator.',
      `const src=new Map([['b',n],['a',n+1]]); const doubled=mapValues(src,x=>x*2);
       assert.equal(reduce(doubled,(acc,x,k)=>acc+k+':'+x+';',''), 'b:'+(2*n)+';a:'+(2*n+2)+';');`),
    check('empty-selection-fold', 'Filtering every entry out of a nonempty map preserves the explicit reducer seed.',
      `const src=new Map([['label',n],['item',n+3]]); const selected=filter(src,x=>x<n); const initial={count:n};
       assert.deepEqual([...selected],[]); assert.equal(reduce(selected,()=>{assert.fail('empty reduction called reducer')},initial),initial);`),
  ] },
  { id: 'set-pipelines', modules: ['set/filter', 'set/map', 'set/reduce'], support: [], checks: [
    check('deduplicate-before-reduce', 'Mapping collisions collapse before reduction and first-seen order is retained.',
      `const src=new Set([n,n+2,n+1,n+4]); const mapped=map(src,x=>(x-n)%2);
       assert.deepEqual([...mapped],[0,1]); assert.equal(reduce(mapped,(acc,x)=>acc*3+x,0),1); assert.equal(src.size,4);`),
    check('transform-then-filter', 'Filtering transformed set members sees transformed values, not source values.',
      `const src=new Set([n+3,n,n+2]); assert.deepEqual([...filter(map(src,x=>x-n),x=>x>0)],[3,2]);
       assert.deepEqual([...src],[n+3,n,n+2]);`),
    check('set-empty-identity', 'A filtered-out set remains empty after mapping and retains the explicit fold seed.',
      `const source=new Set([n,n+1]); const out=map(filter(source,x=>x>n+1),x=>x+2);
       assert.deepEqual([...out],[]); assert.equal(reduce(out,(total,x)=>total+x,2*n),2*n);`),
  ] },
  { id: 'iterator-pipelines', modules: ['iterator/range', 'iterator/scan', 'iterator/dropWhile', 'iterator/takeWhile', 'iterator/zip'],
    support: ['iterator/_internal/iterator'], checks: [
    check('bounded-running-sum', 'A lazy bounded interval feeds an inclusive running total that retains the initial accumulator.',
      `const values=takeWhile(range(n,n+7), x=>x<n+3);
       assert.deepEqual([...scan(values,(acc,x)=>acc+x,0)],[0,n,2*n+1,3*n+3]);`),
    check('zip-after-leading-drop', 'Dropping the initial run aligns the remaining positions with a shorter labels source.',
      `const values=dropWhile(range(n,n+6),x=>x<n+2);
       assert.deepEqual([...zip(values,['left','right'].values())],[[n+2,'left'],[n+3,'right']]);`),
    check('running-count-prefix', 'Taking a running total gives the first allowed prefix and does not include the threshold item.',
      `const totals=scan(range(n,n+5),(acc,x)=>acc+x,0);
       assert.deepEqual([...takeWhile(totals,x=>x<2*n+1)],[0,n]);`),
  ] },
] as const;

export function toolkitTest(batch: typeof toolkitWorkload[number], ids: readonly string[], follow: boolean) {
  return ["import assert from 'node:assert/strict';", "import test from 'node:test';",
    ...batch.modules.map(module => `import { ${module.split('/').at(-1)} } from './src/${module}.ts';`),
    `const n = ${follow ? 11 : 3};`,
    ...batch.checks.filter(row => ids.includes(row.id)).map(row => `test('${row.id}', () => { ${row.body} });`), '',
  ].join('\n');
}
