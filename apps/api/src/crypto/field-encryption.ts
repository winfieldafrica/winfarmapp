import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Application-level encryption for MFA secrets (addendum §G.1), AES-256-GCM.
 * Stored layout: version(1) | iv(12) | tag(16) | ciphertext. The key comes from FIELD_ENCRYPTION_KEY
 * (base64 of 32 random bytes); in production it should be held in the provider's key service.
 */
const VERSION = 1;
const TAG_BYTES = 16; // pinned: a shorter (truncated) authentication tag must never be accepted

export class FieldEncryption {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('FIELD_ENCRYPTION_KEY must be base64 of exactly 32 bytes');
  }

  encrypt(plain: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
  }

  decrypt(stored: Buffer): string {
    if (stored[0] !== VERSION) throw new Error('unsupported field encryption version');
    if (stored.length < 1 + 12 + TAG_BYTES) throw new Error('encrypted field is truncated');
    const decipher = createDecipheriv('aes-256-gcm', this.key, stored.subarray(1, 13), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(stored.subarray(13, 13 + TAG_BYTES));
    return Buffer.concat([decipher.update(stored.subarray(13 + TAG_BYTES)), decipher.final()]).toString(
      'utf8',
    );
  }
}
