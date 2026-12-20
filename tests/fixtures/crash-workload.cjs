// Controlled validation fixture. Tests generate a vulnerable and a corrected Git repository from this source.
const fs = require('node:fs');
const { join } = require('node:path');
const root = process.env.HOME;
const effectsPath = join(root, 'effect.log');
const acknowledgementsPath = join(root, 'acknowledged.log');
const useSeparateAcknowledgement = __REPLAYPROOF_LEDGER__;

function read(path) {
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function persist(path, operation) {
  const fd = fs.openSync(path, 'a');
  try {
    fs.writeFileSync(fd, operation + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const [command, operation, mode] = process.argv.slice(2);
if (command === 'inspect') {
  const effects = read(effectsPath);
  const state = { valid: effects.every(value => value === 'seed' || value === 'retry'),
    seed: effects.filter(value => value === 'seed').length, retry: effects.filter(value => value === 'retry').length };
  fs.writeSync(1, 'REPLAYPROOF_STATE ' + JSON.stringify(state) + '\n');
} else if (command === 'apply' && (operation === 'seed' || operation === 'retry')) {
  const seen = read(useSeparateAcknowledgement ? acknowledgementsPath : effectsPath);
  if (!seen.includes(operation)) {
    persist(effectsPath, operation);
    if (mode === 'pause') {
      fs.writeSync(1, 'REPLAYPROOF_READY\n');
      setInterval(() => {}, 1000); // Wait indefinitely for an external signal, not for a timing window.
    } else if (useSeparateAcknowledgement) {
      persist(acknowledgementsPath, operation);
    }
  }
} else {
  process.exitCode = 2;
}
