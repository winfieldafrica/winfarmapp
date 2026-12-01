import { hash, verify } from '@node-rs/argon2';

/** argon2id with the OWASP minimum profile (m=19 MiB, t=2, p=1); addendum §G.1. */
// algorithm 2 = Argon2id (the package exports it as a const enum, which isolatedModules cannot import).
const OPTIONS = { algorithm: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password, OPTIONS);

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

// Verified against when the email is unknown, so response time does not reveal which accounts exist.
let dummy: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword('not-a-real-password-placeholder');
  await verifyPassword(await dummy, password);
}
