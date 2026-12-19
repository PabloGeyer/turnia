/** Turnia domain core: rule engines, schemas and agent tools. */
export const CORE_PACKAGE = "@turnia/core";

export {
  ConsoleEmailSender,
  createEmailSenderFromEnv,
  type EmailMessage,
  type EmailSender,
  MemoryEmailSender,
  ResendEmailSender,
} from "./email/index.js";
