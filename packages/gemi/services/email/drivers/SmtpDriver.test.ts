import { describe, expect, test, vi } from "vitest";
import { SmtpDriver, type SmtpMessage, type SmtpTransportLike } from "./SmtpDriver";
import type { SendEmailParams } from "./types";

/** A fake transport: records what it was handed, never touches the network. */
function fakeTransport(fail?: Error) {
  const sent: SmtpMessage[] = [];
  const transport: SmtpTransportLike = {
    sendMail: vi.fn(async (message: SmtpMessage) => {
      if (fail) throw fail;
      sent.push(message);
      return { messageId: "<m1@shop.example>" };
    }),
    verify: vi.fn(async () => {
      if (fail) throw fail;
      return true;
    }),
  };
  return { transport, sent };
}

function params(overrides: Partial<SendEmailParams> = {}): SendEmailParams {
  return {
    from: "Shop <hi@shop.example>",
    to: ["ada@example.com"],
    cc: [],
    bcc: [],
    subject: "Your order",
    html: "<p>Hi</p>",
    attachments: [],
    ...overrides,
  };
}

describe("SmtpDriver", () => {
  test("hands the transport every field and reports the Message-ID", async () => {
    const { transport, sent } = fakeTransport();
    const driver = new SmtpDriver({ transport });

    const result = await driver.deliver(
      params({
        cc: ["cc@example.com"],
        replyTo: ["Owner <owner@example.com>"],
        text: "Hi",
        headers: { "List-Unsubscribe": "<https://x/u>" },
        attachments: [{ filename: "a.csv", content: Buffer.from("a"), contentType: "text/csv" }],
        idempotencyKey: "ignored",
      }),
    );

    expect(result).toEqual({ ok: true, id: "<m1@shop.example>" });
    expect(sent[0]).toEqual({
      from: "Shop <hi@shop.example>",
      to: ["ada@example.com"],
      cc: ["cc@example.com"],
      replyTo: ["Owner <owner@example.com>"],
      subject: "Your order",
      html: "<p>Hi</p>",
      text: "Hi",
      headers: { "List-Unsubscribe": "<https://x/u>" },
      attachments: [{ filename: "a.csv", content: Buffer.from("a"), contentType: "text/csv" }],
    });
    expect(driver.provider).toBe("smtp");
    expect(driver.supportsIdempotencyKey).toBe(false);
  });

  test("a refused send reports the server's error", async () => {
    const error = new Error("535 Authentication failed");
    const { transport } = fakeTransport(error);
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await new SmtpDriver({ transport }).deliver(params())).toEqual({
      ok: false,
      id: null,
      error,
    });
    expect(await new SmtpDriver({ transport }).verify()).toEqual({ ok: false, error });
  });

  test("refuses a scheduled send", async () => {
    const { transport } = fakeTransport();
    await expect(
      new SmtpDriver({ transport }).deliver(params({ scheduledAt: "2030-01-01T00:00:00Z" })),
    ).rejects.toThrow(/can't schedule/);
  });

  test("transport options: STARTTLS required, certificate checked against the name", () => {
    expect(
      SmtpDriver.transportOptions({
        host: "smtp.example.com",
        address: "203.0.113.7",
        port: 587,
        auth: { user: "u", pass: "p" },
      }),
    ).toMatchObject({
      host: "203.0.113.7",
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: "u", pass: "p" },
      tls: { servername: "smtp.example.com" },
      pool: false,
    });
    expect(SmtpDriver.transportOptions({ host: "smtp.example.com", port: 465 })).toMatchObject({
      host: "smtp.example.com",
      secure: true,
      requireTLS: false,
    });
    expect(
      SmtpDriver.transportOptions({ host: "relay.local", port: 25, allowPlaintext: true }),
    ).toMatchObject({ requireTLS: false });
    expect(() => SmtpDriver.transportOptions({})).toThrow(/needs a `host`/);
  });
});
