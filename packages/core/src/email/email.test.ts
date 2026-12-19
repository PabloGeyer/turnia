import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleEmailSender } from "./console-sender.js";
import { createEmailSenderFromEnv } from "./index.js";
import { MemoryEmailSender } from "./memory-sender.js";
import { ResendEmailSender } from "./resend-sender.js";

const message = {
  to: "ana@turnia.test",
  subject: "Verificá tu cuenta",
  html: "<p>hola</p>",
  text: "hola",
};

describe("ConsoleEmailSender", () => {
  it("logs the email instead of sending it", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await new ConsoleEmailSender().sendEmail(message);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining(message.to));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining(message.subject));
    spy.mockRestore();
  });
});

describe("MemoryEmailSender", () => {
  it("captures sent emails and finds the latest for a recipient", async () => {
    const sender = new MemoryEmailSender();
    await sender.sendEmail(message);
    await sender.sendEmail({ ...message, subject: "segundo" });

    expect(sender.sent).toHaveLength(2);
    expect(sender.findLatest(message.to)?.subject).toBe("segundo");
    expect(sender.findLatest("otro@turnia.test")).toBeUndefined();
  });

  it("clears captured emails", async () => {
    const sender = new MemoryEmailSender();
    await sender.sendEmail(message);
    sender.clear();
    expect(sender.sent).toHaveLength(0);
  });
});

describe("ResendEmailSender", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts to the Resend API with the right payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as typeof fetch;

    const sender = new ResendEmailSender("re_test_key", "Turnia <no-responder@turnia.app>");
    await sender.sendEmail(message);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] ?? [];
    const [url, init] = call;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer re_test_key" });
    expect(JSON.parse(init?.body as string)).toMatchObject({
      from: "Turnia <no-responder@turnia.app>",
      to: message.to,
      subject: message.subject,
    });
  });

  it("throws when Resend responds with an error", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(new Response("bad request", { status: 400 })) as typeof fetch;

    const sender = new ResendEmailSender("re_test_key", "no-responder@turnia.app");
    await expect(sender.sendEmail(message)).rejects.toThrow(/400/);
  });
});

describe("createEmailSenderFromEnv", () => {
  it("uses Resend when RESEND_API_KEY and EMAIL_FROM are set", () => {
    const sender = createEmailSenderFromEnv({
      RESEND_API_KEY: "re_key",
      EMAIL_FROM: "no-responder@turnia.app",
    } as NodeJS.ProcessEnv);
    expect(sender).toBeInstanceOf(ResendEmailSender);
  });

  it("falls back to console in development without Resend config", () => {
    const sender = createEmailSenderFromEnv({ NODE_ENV: "development" } as NodeJS.ProcessEnv);
    expect(sender).toBeInstanceOf(ConsoleEmailSender);
  });

  it("fails fast in production without Resend config", () => {
    expect(() => createEmailSenderFromEnv({ NODE_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      /RESEND_API_KEY/,
    );
  });
});
