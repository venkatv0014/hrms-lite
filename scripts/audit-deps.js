// Dependency report (SECURITY.md §7). Usage: npm run audit:deps
// fs only: this script does not call npm or the network. Run `npm audit` yourself afterwards.

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const registry = 'https://registry.npmjs.org/';

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lockPath = path.join(root, 'package-lock.json');

const lines = [];
const problems = [];

lines.push(`Dependency report - ${new Date().toISOString().slice(0, 10)}`);
lines.push(`Node ${process.version} on ${process.platform}`);
lines.push(`Direct dependencies (${Object.keys(pkg.dependencies ?? {}).length}):`);
for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
  lines.push(`  ${name}@${version}`);
}
lines.push('');

if (!fs.existsSync(lockPath)) {
  problems.push('package-lock.json is missing (SECURITY.md §7 requires it)');
} else {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const entries = Object.entries(lock.packages ?? {}).filter(([key]) => key !== '');

  lines.push(`Lockfile entries: ${entries.length}`);
  for (const [key, entry] of entries) {
    if (!entry.version) continue;
    if (!entry.integrity) problems.push(`${key}: missing integrity hash`);
    if (entry.resolved && !entry.resolved.startsWith(registry)) {
      problems.push(`${key}: resolved host is not registry.npmjs.org (${entry.resolved})`);
    }
  }
  lines.push(`Lockfile version: ${lock.lockfileVersion}`);
}

lines.push('');
lines.push('Checked: every locked package has an integrity hash and a registry.npmjs.org URL.');
lines.push('Run these before go-live and monthly (they need the network):');
lines.push('  npm audit');
lines.push('  npm ls --all');
lines.push('Optional: osv-scanner, gitleaks on the repository.');

if (problems.length > 0) {
  lines.push('');
  lines.push(`PROBLEMS (${problems.length}):`);
  for (const problem of problems) lines.push(`  - ${problem}`);
}

const report = lines.join('\n');
console.log(report);

const outDir = path.join(root, 'docs');
const outFile = path.join(outDir, `deps-${new Date().toISOString().slice(0, 7)}.txt`);
fs.writeFileSync(outFile, `${report}\n`);
console.log(`\nwritten: ${path.relative(root, outFile)}`);

if (problems.length > 0) process.exitCode = 1;
