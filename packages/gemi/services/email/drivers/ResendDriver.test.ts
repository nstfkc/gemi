import { afterEach, describe, expect, test, vi } from "vitest";
import type { SendEmailParams } from "./types";

const send = vi.fn();

// A fake SDK: the driver imports `resend` on the first send. No network.
vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));

const { ResendDriver } = await import("./ResendDriver");

function params(overrides: Partial<SendEmailParams> = {}): SendEmailParams {
  return {
    from: "Acme <updates@transactional.example.com>",
    to: ["ada@example.com"],
    cc: [],
    bcc: [],
    subject: "Your payment failed",
    html: "<p>Hi</p>",
    attachments: [],
    ...overrides,
  };
}

afterEach(() => {
  send.mockReset();
  vi.restoreAllMocks();
});

describe("ResendDriver", () => {
  test("reports the message id of an accepted send", async () => {
    send.mockResolvedValue({ data: { id: "re_1" }, error: null });
    expect(await new ResendDriver("key").deliver(params())).toEqual({
      ok: true,
      id: "re_1",
    });
  });

  test("logs only status, name and code of a provider error, and returns the full error", async () => {
    const error = {
      name: "validation_error",
      statusCode: 422,
      message: "Invalid `to` field. ada@example.com is on the suppression list.",
    };
    send.mockResolvedValue({ data: null, error });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await new ResendDriver("key").deliver(params());

    expect(result).toEqual({ ok: false, id: null, error });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual([
      "[gemi] Email delivery failed",
      { provider: "resend", status: 422, name: "validation_error" },
    ]);
    expect(JSON.stringify(spy.mock.calls)).not.toContain("ada@example.com");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("suppression");
  });

  test("drops a name or code that isn't an identifier", async () => {
    send.mockResolvedValue({
      data: null,
      error: { name: "ada@example.com", code: "bad address ada@example.com" },
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    await new ResendDriver("key").deliver(params());

    expect(spy.mock.calls[0][1]).toEqual({ provider: "resend" });
  });
});
