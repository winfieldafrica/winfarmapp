import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Outgoing email (invitations). No provider is chosen yet (setup guide Part 2), so:
 *  - MemoryMailer: tests read sent messages directly.
 *  - LocalFileMailer: development only; writes each message to .local-mail/ (gitignored), never to logs.
 * Production startup fails until a provider adapter exists (docs/assumptions.md).
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
}
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  async send(mail: Mail) {
    this.sent.push(mail);
  }
}

export class LocalFileMailer implements Mailer {
  constructor(private readonly dir: string) {}
  async send(mail: Mail) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      join(this.dir, `${Date.now()}-${mail.to.replace(/[^a-z0-9@.]/gi, '_')}.txt`),
      `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`,
    );
  }
}
