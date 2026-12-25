import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

let checkedJs = 0;
for (const directory of ['www', 'scripts', 'test', 'eval']) {
  const dirPath = path.join(root, directory);
  if (!fs.existsSync(dirPath)) continue;
  const entries = fs.readdirSync(dirPath, { recursive: true });
  for (const rel of entries) {
    const relStr = String(rel);
    if (!/\.(mjs|js)$/.test(relStr)) continue;
    const fullPath = path.join(dirPath, relStr);
    if (!fs.statSync(fullPath).isFile()) continue;
    execFileSync(process.execPath, ['--check', fullPath], {
      stdio: 'inherit',
      env: process.env,
    });
    checkedJs++;
  }
}

const jsonCandidates = [
  'package.json',
  'capacitor.config.json',
  'www/manifest.webmanifest',
  'ios/App/App/capacitor.config.json',
  'eval/baseline.json',
];

let checkedJson = 0;
for (const rel of jsonCandidates) {
  const fullPath = path.join(root, rel);
  if (!fs.existsSync(fullPath)) continue;
  const raw = fs.readFileSync(fullPath, 'utf8');
  JSON.parse(raw);
  checkedJson++;
}

console.log(`Syntax and JSON checks passed (${checkedJs} JS/MJS files, ${checkedJson} JSON files).`);
