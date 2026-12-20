import { relative } from 'node:path';

const inAnalysisScope = sourcePath => /^(?:src\/.*\.ts|scripts\/.*\.mjs)$/.test(sourcePath.replaceAll('\\', '/'));

export default {
  outputDir: 'coverage',
  reports: ['lcovonly', 'text-summary'],
  outputFilter: ({ sourcePath }) => inAnalysisScope(sourcePath),
  all: { dir: ['src', 'scripts'], filter: filePath => inAnalysisScope(relative(process.cwd(), filePath)) },
};
