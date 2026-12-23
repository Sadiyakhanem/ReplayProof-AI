// Reviewed deterministic numerical oracles. The runner generates test files, never provider code.
const contracts = [
  ['harmonic-tiny', 'assert.equal(ss.harmonicMean([1e-308, 1e-308]), 1e-308);'],
  ['harmonic-rational', 'const x = xs.map(x => 1 + Math.abs(x)); const d = x.reduce((p, v) => p * BigInt(v), 1n); close(ss.harmonicMean(x), ratio(BigInt(x.length) * d, x.reduce((s, v) => s + d / BigInt(v), 0n)));'],
  ['compensated-cancellation', 'for (const x of [1, 3, -2, 17]) assert.equal(ss.sum([2**55, x, -(2**55)]), x);'],
  ['mean-exact-moments', 'close(ss.mean(xs), ratio(bigsum(xs), BigInt(xs.length)));'],
  ['population-variance', 'const n = BigInt(xs.length); const s = bigsum(xs); const square = xs.reduce((a, v) => a + BigInt(v)**2n, 0n); close(ss.variance(xs), ratio(n*square-s*s, n*n));'],
  ['sample-variance', 'const n = BigInt(xs.length); const s = bigsum(xs); const square = xs.reduce((a, v) => a + BigInt(v)**2n, 0n); close(ss.sampleVariance(xs), ratio(n*square-s*s, n*(n-1n)));'],
  ['sample-covariance', 'const n = BigInt(xs.length); const xy = xs.reduce((s, x, i) => s + BigInt(x)*BigInt(ys[i]), 0n); const expected = ratio(n*xy-bigsum(xs)*bigsum(ys), n*(n-1n)); close(ss.sampleCovariance(xs, ys), expected); close(ss.sampleCovariance(ys, xs), expected);'],
  ['weighted-mean', 'const w = ys.map(y => 1+Math.abs(y)%7); const num = xs.reduce((s, x, i) => s + BigInt(x)*BigInt(w[i]), 0n); close(ss.weightedMean(xs, w), ratio(num, bigsum(w))); close(ss.weightedMean(xs, w.map(y => y*3)), ratio(num, bigsum(w)));'],
  ['weighted-variance', 'const w = ys.map(y => 1+Math.abs(y)%7); const m = xs.flatMap((x,i) => Array(w[i]).fill(x)); const n = BigInt(m.length); const s = bigsum(m); const sq = m.reduce((a,v) => a+BigInt(v)**2n, 0n); close(ss.weightedVariance(xs,w), ratio(n*sq-s*s,n*n));'],
  ['extent', 'assert.deepEqual(ss.extent(xs), [Math.min(...xs), Math.max(...xs)]);'],
  ['median', 'const s = [...xs].sort((a,b)=>a-b); const k=(s.length-1)/2; assert.equal(ss.median(xs), (s[Math.floor(k)]+s[Math.ceil(k)])/2);'],
  ['quantile-type-seven', 'const s=[...xs].sort((a,b)=>a-b); const ps=[0,1/8,1/4,1/2,7/8,1]; const got=ss.quantile(xs,ps); ps.forEach((p,i)=> { const k=p*(s.length-1); const j=Math.floor(k); close(got[i], (1-(k-j))*s[j]+(k-j)*s[Math.ceil(k)]); });'],
  ['quickselect-order-statistic', 'const copy=[...xs]; const k=Math.floor(xs.length/2); ss.quickselect(copy,k); const sorted=[...xs].sort((a,b)=>a-b); assert.equal(copy[k],sorted[k]); assert(copy.slice(0,k).every(x=>x<=copy[k])); assert(copy.slice(k+1).every(x=>x>=copy[k])); assert.deepEqual(copy.sort((a,b)=>a-b),sorted);'],
  ['linear-regression-affine', 'const slope=xs[0]; const offset=ys[0]; const result=ss.linearRegression(xs.map((_, i)=>[i,slope*i+offset])); close(result.m,slope); close(result.b,offset);'],
  ['scaled-rms-large-and-small', 'for (const x of [1e-300, 1e300]) { close(ss.scaledRootMeanSquare([x,-x])/x,1); close(ss.scaledRootMeanSquare([x,0])/x,Math.SQRT1_2); }'],
  ['geometric-scale', 'const xs2=xs.map(x=>1+Math.abs(x)); const expected=Math.exp(xs2.reduce((s,x)=>s+Math.log(x),0)/xs2.length); close(ss.geometricMean(xs2),expected);'],
  ['positive-logit-symmetry', 'const p=(1+Math.abs(xs[0])%31)/64; close(ss.logit(p), -ss.logit(1-p)); close(ss.logit(p), Math.log(p)-Math.log1p(-p));'],
  ['binomial-fair-coefficients', 'const n=2+xs.length; const pmf=ss.binomialDistribution(n,0.5); let choose=1; for(let k=0;k<pmf.length;k++){ close(pmf[k],choose/2**n); choose=choose*(n-k)/(k+1); } assert(pmf.reduce((s,p)=>s+p,0)>0.999);'],
  ['poisson-recurrence', 'const lambda=1+Math.abs(xs[0])%10; const pmf=ss.poissonDistribution(lambda); close(pmf[0],Math.exp(-lambda)); for(let i=1;i<pmf.length;i++) close(pmf[i],pmf[i-1]*lambda/i); assert(pmf.reduce((s,p)=>s+p,0)>0.999);'],
  ['bisect-square-root', 'const target=1+Math.abs(xs[0]); close(ss.bisect(x=>x*x-target,0,target+1,80,1e-13),Math.sqrt(target));'],
  ['factorial-integral', 'let n=1n; for(let i=0;i<=22;i++){ if(i>0)n*=BigInt(i); close(ss.factorial(i),Number(n)); }'],
  ['combinations-enumeration', 'const input=[0,1,2,3,4,5]; const n=1+Math.abs(xs[0])%5; const masks=Array.from({length:64},(_,i)=>input.filter(j=>i&(1<<j))).filter(x=>x.length===n); assert.deepEqual(ss.combinations(input,n).map(x=>x.join()).sort(),masks.map(x=>x.join()).sort());'],
  ['variance-translation', 'close(ss.variance(xs.map(x=>x+10000)),ss.variance(xs));'],
  ['sampling-without-replacement', 'const x=xs.map((_,i)=>i); const y=ss.sample(x, 2, ()=>next()/2**32); assert.equal(y.length,2); assert.equal(new Set(y).size,2); assert(y.every(v=>x.includes(v)));'],
  ['reservoir-size-and-membership', 'const x=xs.map((_,i)=>i); const y=ss.reservoirSample(x.values(), 2, ()=>next()/2**32); assert.equal(y.length,2); assert.equal(new Set(y).size,2); assert(y.every(v=>x.includes(v)));'],
  ['sampling-singleton-replacement', 'assert.deepEqual(ss.sampleWithReplacement([xs[0]], 4, ()=>next()/2**32), Array(4).fill(xs[0]));'],
  ['shuffle-preserves-multiset', 'const y=ss.shuffle(xs, ()=>next()/2**32); assert.deepEqual(y.sort((a,b)=>a-b),[...xs].sort((a,b)=>a-b));'],
  ['permutation-equal-constants', 'const p=ss.permutationTest([xs[0],xs[0]],[xs[0],xs[0]],"two_side", 16, ()=>next()/2**32); assert.equal(p,1);'],
  ['normal-symmetry', 'const x=xs[0]/32; close(ss.cumulativeStdNormalProbability(x)+ss.cumulativeStdNormalProbability(-x),1,0.0002);'],
] as const;

const directed = new Set(['harmonic-tiny', 'compensated-cancellation', 'scaled-rms-large-and-small', 'factorial-integral']);
export function generatedContracts() {
  return Object.fromEntries(contracts.map(([id, check]) => [`generated/${id}.test.js`, `import assert from 'node:assert/strict';
import test from 'node:test';
import * as ss from '../index.js';
const close = (actual, expected, tolerance = 1e-10) => {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance * Math.max(1, Math.abs(expected))) assert.equal(actual, expected);
};
const bigsum = values => values.reduce((s, x) => s + BigInt(x), 0n);
const ratio = (a, b) => Number(a) / Number(b);
test(${JSON.stringify(id)}, () => {
  ${directed.has(id) ? check : `let seed = 0x9c312ff1;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const sample = n => Array.from({length:n}, () => ((next() >>> 16) % 201) - 100);
  for (let i = 0; i < 128; i++) {
    const xs = sample(2 + ((next() >>> 16) % 15));
    const ys = sample(xs.length);
    ${check}
  }`}
});
`]));
}

export const harmonicInvestigation = `import assert from 'node:assert/strict';
import test from 'node:test';
import { harmonicMean } from '../index.js';
test('harmonic-singleton-control', () => assert.equal(harmonicMean([2]), 2));
test('harmonic-singleton-overflow', () => assert.equal(harmonicMean([Number.MIN_VALUE]), Number.MIN_VALUE));
`;
