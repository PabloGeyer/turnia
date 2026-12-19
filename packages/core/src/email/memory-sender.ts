import type { EmailMessage, EmailSender } from "./types.js";

/** Captures sent emails in memory instead of sending them. For tests only. */
export class MemoryEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];

  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }

  findLatest(to: string): EmailMessage | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const message = this.sent[i];
      if (message?.to === to) return message;
    }
    return undefined;
  }

  clear(): void {
    this.sent.length = 0;
  }
}
