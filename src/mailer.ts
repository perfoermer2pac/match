import type { Config } from './config.js';

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** DEV ONLY: does not send anything, prints the message to the server console. */
export class ConsoleDevMailer implements Mailer {
  async send(to: string, subject: string, text: string): Promise<void> {
    console.log(`\n[DEV MAILER - NOT SENT] to=${to} subject="${subject}"\n${text}\n[/DEV MAILER]\n`);
  }
}

/** Keeps messages in memory. Used by tests. */
export class MemoryMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(to: string, subject: string, text: string): Promise<void> {
    this.sent.push({ to, subject, text });
  }
  lastCodeFor(email: string): string | undefined {
    const m = [...this.sent].reverse().find((x) => x.to === email);
    return m?.text.match(/\b(\d{6})\b/)?.[1];
  }
}

/** Sends via Resend HTTP API (https://resend.com). Any other provider: implement Mailer. */
export class ResendMailer implements Mailer {
  constructor(
    private apiKey: string,
    private from: string,
  ) {}
  async send(to: string, subject: string, text: string): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [to], subject, text }),
    });
    if (!res.ok) throw new Error(`mailer failed: HTTP ${res.status}`);
  }
}

export function createMailer(cfg: Config['mailer']): Mailer {
  if (cfg.kind === 'resend') {
    if (!cfg.resendApiKey) throw new Error('MAILER=resend requires RESEND_API_KEY');
    return new ResendMailer(cfg.resendApiKey, cfg.from);
  }
  return new ConsoleDevMailer();
}
