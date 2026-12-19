export { ConsoleEmailSender } from "./console-sender.js";
export { MemoryEmailSender } from "./memory-sender.js";
export { ResendEmailSender } from "./resend-sender.js";
export type { EmailMessage, EmailSender } from "./types.js";

import { ConsoleEmailSender } from "./console-sender.js";
import { ResendEmailSender } from "./resend-sender.js";
import type { EmailSender } from "./types.js";

/**
 * Picks the email sender from the environment: Resend when RESEND_API_KEY
 * and EMAIL_FROM are both set, console logging otherwise. Production must
 * have Resend configured; a missing config there fails fast instead of
 * silently logging emails nobody receives.
 */
export function createEmailSenderFromEnv(env: NodeJS.ProcessEnv = process.env): EmailSender {
  const apiKey = env.RESEND_API_KEY;
  const from = env.EMAIL_FROM;

  if (apiKey && from) {
    return new ResendEmailSender(apiKey, from);
  }

  if (env.NODE_ENV === "production") {
    throw new Error("RESEND_API_KEY and EMAIL_FROM must be set in production");
  }

  return new ConsoleEmailSender();
}
