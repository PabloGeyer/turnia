import type { EmailMessage, EmailSender } from "./types.js";

const RESEND_API_URL = "https://api.resend.com/emails";

/**
 * Sends email through Resend's HTTP API directly via fetch, instead of
 * adding the `resend` SDK as a dependency: it is a thin wrapper over the
 * same endpoint, and avoiding it keeps the supply-chain surface smaller.
 */
export class ResendEmailSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async sendEmail(message: EmailMessage): Promise<void> {
    const response = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Resend respondió ${response.status}: ${body}`);
    }
  }
}
