// `pnpm keys:local`: LOCAL DEVELOPMENT ONLY. Replaces the dummy JWT and entitlement signing keys and FIELD_ENCRYPTION_KEY in .env
// with freshly generated ones (Ed25519 key pair, 32 random bytes). Never touches a value that is not a dummy,
// and refuses to run when NODE_ENV=production. Staging/production keys come from the secret manager (guide 6.3).
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing: keys:local is for local development only.');
  process.exit(1);
}
if (!existsSync('.env')) {
  console.error('No .env file. Run: cp .env.example .env');
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const oneLine = (pem) => pem.trim().replace(/\n/g, '\\n');
const ent = generateKeyPairSync('ed25519');
const fresh = {
  JWT_ACCESS_PRIVATE_KEY: oneLine(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  JWT_ACCESS_PUBLIC_KEY: oneLine(publicKey.export({ type: 'spki', format: 'pem' })),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  ENTITLEMENT_PRIVATE_KEY: oneLine(ent.privateKey.export({ type: 'pkcs8', format: 'pem' })),
};
let env = readFileSync('.env', 'utf8');
const changed = [];
for (const [name, value] of Object.entries(fresh)) {
  const re = new RegExp(`^${name}=dummy-not-a-real-key$`, 'm');
  if (re.test(env)) {
    env = env.replace(re, `${name}=${value}`);
    changed.push(name);
  }
}
writeFileSync('.env', env);
console.log(
  changed.length
    ? `generated local ${changed.join(', ')} in .env`
    : 'local keys already set; nothing changed',
);
