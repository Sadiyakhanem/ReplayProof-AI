import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { extname, join } from 'node:path';

const ignored = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.venv', 'target']);
const sourceExtensions = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py', '.go', '.java', '.cs', '.rs', '.rb', '.sql']);
const manifestNames = new Set(['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'Gemfile']);
const rules = [
  ['database-write', /\b(?:INSERT\s+INTO|UPDATE\s+[\w.]+\s+SET|DELETE\s+FROM|\w+\.(?:insert(?:One|Many)?|update(?:One|Many)?|upsert|delete(?:One|Many)|commit|transaction)\s*\()/i],
  ['asynchronous-operation', /\b(?:await\s+|async\s+(?:function\b|\(|\w+\s*\()|(?:Promise\.(?:all|race|any)|setTimeout|create_task)\s*\()/],
  ['file-persistence', /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rename(?:Sync)?|write_text|write_bytes|WriteFile|File\.WriteAll\w*)\s*\(/],
  ['retry', /\b(?:retry\w*|backoff\w*)\s*\(/i],
  ['state-transition', /\b(?:(?:state|status)\s*=(?!=|>)|(?:setState|setStatus|transitionTo)\s*\()/],
] as const;

export interface InvestigationReport {
  schemaVersion: 1;
  sourceFilesScanned: number;
  topLevel: string[];
  manifests: { path: string; kind: string; testScripts: { name: string; command: string }[]; warning?: string }[];
  testFiles: string[];
  candidates: { path: string; line: number; category: typeof rules[number][0]; classification: 'candidate-risk' }[];
  confirmedBugs: [];
  limitsReached: string[];
}

export function discoverTargets(root: string): InvestigationReport {
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Discovery requires a real checkout directory');
  const report: InvestigationReport = {
    schemaVersion: 1, sourceFilesScanned: 0, topLevel: [], manifests: [], testFiles: [],
    candidates: [], confirmedBugs: [], limitsReached: [],
  };
  const limits = new Set<string>();
  const maxFile = 256 * 1024;
  const buffer = Buffer.allocUnsafe(maxFile + 1);
  let remainingBytes = 16 * 1024 * 1024;
  let remainingEntries = 5000;
  const queue = [''];

  // Cloned symlinks are skipped. ReplayProof's data directory must not be writable by another process.
  function readText(path: string): string | undefined {
    if (remainingBytes < 1) { limits.add('total text bytes'); return; }
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return;
      if (stat.size > maxFile) { limits.add('text file size'); return; }
      if (stat.size > remainingBytes) { limits.add('total text bytes'); return; }
      const length = readSync(fd, buffer, 0, Math.min(stat.size + 1, remainingBytes), 0);
      remainingBytes -= length;
      const bytes = buffer.subarray(0, length);
      if (!bytes.includes(0)) return bytes.toString('utf8');
    } finally {
      closeSync(fd);
    }
  }

  for (let i = 0; i < queue.length && remainingEntries > 0; i++) {
    const directory = queue[i];
    const dir = opendirSync(join(root, directory));
    const entries = [];
    try {
      while (remainingEntries > 0) {
        const entry = dir.readSync();
        if (!entry) break;
        entries.push(entry);
        remainingEntries--;
      }
    } finally {
      dir.closeSync();
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (!directory) report.topLevel.push(relative);
      if (entry.isDirectory()) { queue.push(relative); continue; }
      if (!entry.isFile()) continue;
      const path = join(root, relative);
      if (manifestNames.has(entry.name)) {
        const manifest: InvestigationReport['manifests'][number] = { path: relative, kind: entry.name, testScripts: [] };
        report.manifests.push(manifest);
        if (entry.name === 'package.json') {
          const text = readText(path);
          if (text === undefined) { manifest.warning = 'Manifest skipped (binary or scan limit)'; continue; }
          try {
            const data = JSON.parse(text);
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Not an object');
            if (data.scripts && typeof data.scripts === 'object' && !Array.isArray(data.scripts)) {
              for (const [name, script] of Object.entries(data.scripts)) {
                if (/^(?:test(?:[:.-]|$)|check|verify)/.test(name) && typeof script === 'string') {
                  manifest.testScripts.push({ name, command: script });
                }
              }
            }
          } catch {
            manifest.warning = 'Invalid package.json';
          }
        }
        continue;
      }
      if (!sourceExtensions.has(extname(entry.name).toLowerCase())) continue;
      if (/(?:(?:^|\/)(?:(?:tests?|spec|__tests__)\/|test_)|(?:\.test|\.spec|_test)\.[^.]+$)/i.test(relative)) {
        report.testFiles.push(relative);
      }
      const text = readText(path);
      if (text === undefined) continue;
      report.sourceFilesScanned++;
      if (report.candidates.length >= 1000) continue;
      for (const [index, line] of text.split('\n').entries()) {
        if (report.candidates.length >= 1000) { limits.add('candidates'); break; }
        for (const [category, pattern] of rules) {
          if (!pattern.test(line)) continue;
          if (report.candidates.length >= 1000) { limits.add('candidates'); break; }
          report.candidates.push({ path: relative, line: index + 1, category, classification: 'candidate-risk' });
        }
      }
    }
  }
  if (remainingEntries === 0) limits.add('directory entries');
  if (report.candidates.length === 1000) limits.add('candidates');
  report.limitsReached = [...limits];
  return report;
}
