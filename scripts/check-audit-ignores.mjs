// `pnpm check:audit-ignores` (CI): every audit ignore must be an exact GHSA ID, documented in
// infra/audit-ignores.json with a reason and an expiry, and not past that expiry. The two lists must match.
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const today = (process.env.AUDIT_IGNORE_TODAY ?? new Date().toISOString()).slice(0, 10); // override for tests only
const workspace = readFileSync(new URL('pnpm-workspace.yaml', root), 'utf8');
const block = /^auditConfig:\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(workspace)?.[1] ?? '';
if (/ignoreCves|ignoreGhsas:\s*\[|\*/.test(block)) {
  console.error('auditConfig may only use a block list of exact GHSA IDs under ignoreGhsas.');
  process.exit(1);
}
const configured = [...block.matchAll(/^\s+-\s+(\S+)\s*$/gm)].map((m) => m[1]);
const documented = JSON.parse(readFileSync(new URL('infra/audit-ignores.json', root), 'utf8'));

const errors = [];
for (const id of configured) {
  if (!/^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/.test(id)) errors.push(`${id} is not an exact GHSA ID`);
  if (!documented.some((d) => d.ghsa === id))
    errors.push(`${id} is ignored but not documented in infra/audit-ignores.json`);
}
for (const d of documented) {
  if (!configured.includes(d.ghsa))
    errors.push(`${d.ghsa} is documented but not configured; remove the stale entry`);
  for (const k of ['reason', 'added', 'expires', 'removal']) if (!d[k]) errors.push(`${d.ghsa} has no ${k}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.expires ?? '')) errors.push(`${d.ghsa} expiry must be YYYY-MM-DD`);
  else if (today > d.expires)
    errors.push(`${d.ghsa} expired on ${d.expires} and is still ignored. ${d.removal}`);
}
if (errors.length) {
  console.error(`Audit ignores check FAILED:\n  - ${errors.join('\n  - ')}`);
  process.exit(1);
}
console.log(
  `Audit ignores OK (${configured.length}): ${documented.map((d) => `${d.ghsa} until ${d.expires}`).join(', ') || 'none'}`,
);
