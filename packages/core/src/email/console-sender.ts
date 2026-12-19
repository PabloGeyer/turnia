import type { EmailMessage, EmailSender } from "./types.js";

/** Logs emails instead of sending them. For development only, never production. */
export class ConsoleEmailSender implements EmailSender {
  async sendEmail(message: EmailMessage): Promise<void> {
    console.log(`[email] para=${message.to} asunto="${message.subject}"\n${message.text}`);
  }
}
