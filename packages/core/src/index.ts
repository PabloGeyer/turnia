/** Turnia domain core: rule engines, schemas and agent tools. */
export const CORE_PACKAGE = "@turnia/core";

export * from "./bot/index.js";
export * from "./config/index.js";
export {
  ConsoleEmailSender,
  createEmailSenderFromEnv,
  type EmailMessage,
  type EmailSender,
  MemoryEmailSender,
  ResendEmailSender,
} from "./email/index.js";
export * from "./entorno/index.js";
export * from "./pagos/index.js";
export * from "./panel/index.js";
export * from "./turnos/index.js";
