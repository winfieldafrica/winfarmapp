import { SignJWT, importPKCS8, importSPKI, jwtVerify, type CryptoKey, type KeyObject } from 'jose';

/**
 * Signed tokens (EdDSA / Ed25519). Claims carry identity only: roles and memberships are read from the
 * database on every request (addendum §C.3), so revocation is immediate.
 *  - access:     15 minutes (addendum §G.1 proposal); amr says how the session was authenticated.
 *  - mfa:        5 minutes, only for POST /v1/auth/mfa/verify after a correct password.
 *  - mfa_enroll: 15 minutes, only for the MFA enrolment endpoints.
 */
export type Purpose = 'access' | 'mfa' | 'mfa_enroll';
export type Amr = 'pwd' | 'otp';
export const TTL_SECONDS: Record<Purpose, number> = { access: 15 * 60, mfa: 5 * 60, mfa_enroll: 15 * 60 };

const ISSUER = 'winfield-api';
const ALG = 'EdDSA';
type Key = CryptoKey | KeyObject;

export interface VerifiedToken {
  sub: string;
  purpose: Purpose;
  amr: Amr[];
}

export class TokenSigner {
  private constructor(
    private readonly privateKey: Key,
    private readonly publicKey: Key,
  ) {}

  static async fromPem(privatePem: string, publicPem: string): Promise<TokenSigner> {
    return new TokenSigner(await importPKCS8(privatePem, ALG), await importSPKI(publicPem, ALG));
  }

  sign(sub: string, purpose: Purpose, amr: Amr[]): Promise<string> {
    return new SignJWT({ purpose, amr })
      .setProtectedHeader({ alg: ALG })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience(purpose)
      .setIssuedAt()
      .setExpirationTime(`${TTL_SECONDS[purpose]}s`)
      .sign(this.privateKey);
  }

  /** Verifies signature, expiry, issuer and that the token was issued for exactly this purpose. */
  async verify(token: string, purpose: Purpose): Promise<VerifiedToken | null> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        issuer: ISSUER,
        audience: purpose,
        algorithms: [ALG],
      });
      if (payload['purpose'] !== purpose || typeof payload.sub !== 'string') return null;
      const amr = Array.isArray(payload['amr']) ? (payload['amr'] as Amr[]) : [];
      return { sub: payload.sub, purpose, amr };
    } catch {
      return null;
    }
  }
}
