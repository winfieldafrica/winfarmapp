/**
 * Signed offline entitlement (spec §3.4, addendum §F.7). The API signs, with ENTITLEMENT_PRIVATE_KEY (Ed25519),
 * the list of ACTIVE cycles a person may record against, with an expiry of now + the offline grace period
 * (setting `offline_grace_days`). The app verifies it with the public key built into the app, so it can work
 * offline without trusting anything it cannot check. The server remains the authority: the database gate decides
 * every write when it syncs.
 */
import { SignJWT, errors, importPKCS8, importSPKI, jwtVerify } from 'jose';

export const ENTITLEMENT_AUDIENCE = 'winfield-entitlement';
export const ENTITLEMENT_ISSUER = 'winfield-api';
const ALG = 'EdDSA';

export interface EntitledCycle {
  cycle_id: string;
  farm_id: string;
  block_id: string;
}

export interface Entitlement {
  userId: string;
  cycles: EntitledCycle[];
  issuedAt: Date;
  expiresAt: Date;
}

export type EntitlementCheck =
  | ({ ok: true } & Entitlement)
  | { ok: false; reason: 'expired' | 'invalid_signature' | 'wrong_audience' | 'malformed' };

export async function signEntitlement(
  privateKeyPem: string,
  input: { userId: string; cycles: EntitledCycle[]; now: Date; graceDays: number },
): Promise<{ token: string; expiresAt: Date }> {
  if (!(input.graceDays > 0)) throw new Error('graceDays must be positive');
  const key = await importPKCS8(privateKeyPem, ALG);
  const iat = Math.floor(input.now.getTime() / 1000);
  const exp = iat + Math.round(input.graceDays * 86_400);
  const token = await new SignJWT({ cycles: input.cycles })
    .setProtectedHeader({ alg: ALG, typ: 'winfield-entitlement+jwt' })
    .setSubject(input.userId)
    .setIssuer(ENTITLEMENT_ISSUER)
    .setAudience(ENTITLEMENT_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(key);
  return { token, expiresAt: new Date(exp * 1000) };
}

/** Client-side check. `now` is passed in (device clock); a token past its expiry is refused, never trusted. */
export async function verifyEntitlement(
  token: string,
  publicKeyPem: string,
  now: Date,
): Promise<EntitlementCheck> {
  try {
    const key = await importSPKI(publicKeyPem, ALG);
    const { payload } = await jwtVerify(token, key, {
      algorithms: [ALG],
      issuer: ENTITLEMENT_ISSUER,
      audience: ENTITLEMENT_AUDIENCE,
      currentDate: now,
      clockTolerance: 0,
    });
    const cycles = payload['cycles'];
    if (
      typeof payload.sub !== 'string' ||
      !Array.isArray(cycles) ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return { ok: false, reason: 'malformed' };
    }
    return {
      ok: true,
      userId: payload.sub,
      cycles: cycles as EntitledCycle[],
      issuedAt: new Date(payload.iat * 1000),
      expiresAt: new Date(payload.exp * 1000),
    };
  } catch (e) {
    if (e instanceof errors.JWTExpired) return { ok: false, reason: 'expired' };
    if (e instanceof errors.JWSSignatureVerificationFailed) return { ok: false, reason: 'invalid_signature' };
    if (e instanceof errors.JWTClaimValidationFailed)
      return { ok: false, reason: e.claim === 'exp' ? 'expired' : 'wrong_audience' };
    return { ok: false, reason: 'malformed' };
  }
}
