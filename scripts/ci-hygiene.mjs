import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

let trackedFiles = [];
try {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  trackedFiles = out.split('\0').filter(Boolean);
} catch (err) {
  console.error('CI hygiene check failed: unable to list tracked git files.');
  console.error(err?.message || String(err));
  process.exit(1);
}

const forbiddenExact = new Set([
  'eval/latest-report.json',
  'eval/latest-report.md',
  'eval/local-tracks.json',
  '.env',
  '.env.local',
  'settings.json',
]);

const forbiddenExtRe = /\.(pem|p12|mobileprovision)$/i;
const binaryExtRe = /\.(png|wav|m4a|mp3|ico|svg|jpg|jpeg|pdf|zip|ipa|woff2?|ttf|otf)$/i;
const secretPatterns = [
  { name: 'Google API key', regex: /AIzaSy[0-9A-Za-z_-]{20,}/ },
  { name: 'Groq API key', regex: /gsk_[0-9A-Za-z]{20,}/ },
  { name: 'Private key header', regex: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const violations = [];

for (const relRaw of trackedFiles) {
  const rel = relRaw.replace(/\\/g, '/');
  if (forbiddenExact.has(rel) || forbiddenExact.has(path.posix.basename(rel)) && (rel.endsWith('/.env') || rel.endsWith('/.env.local') || rel.endsWith('/settings.json'))) {
    violations.push(`Forbidden tracked file: ${rel}`);
    continue;
  }
  if (forbiddenExtRe.test(rel)) {
    violations.push(`Forbidden credential/provisioning file tracked: ${rel}`);
    continue;
  }
  if (rel.startsWith('test/') || binaryExtRe.test(rel)) {
    continue;
  }
  const fullPath = path.join(root, rel);
  if (!fs.existsSync(fullPath)) continue;
  const stat = fs.statSync(fullPath);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
  const content = fs.readFileSync(fullPath, 'utf8');
  for (const pat of secretPatterns) {
    if (pat.regex.test(content)) {
      violations.push(`Potential secret (${pat.name}) detected in: ${rel}`);
    }
  }
}

if (violations.length > 0) {
  console.error('CI repo hygiene check FAILED:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`CI repo hygiene check passed (${trackedFiles.length} tracked files checked).`);
