import type { EmailDeliveryResult, SendEmailParams } from "./types";
import { EmailDriver } from "./EmailDriver";
import { logDeliveryError } from "./logDeliveryError";

/**
 * The message this driver hands its transport: nodemailer's `sendMail` input,
 * declared structurally so `nodemailer` stays an optional peer dependency.
 */
export interface SmtpMessage {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  messageId?: string;
}

/** The slice of a nodemailer transport this driver uses. Tests pass a fake. */
export interface SmtpTransportLike {
  sendMail(message: SmtpMessage): Promise<{ messageId?: string }>;
  verify?(): Promise<unknown>;
  close?(): void;
}

export interface SmtpDriverConfig {
  /** The server's name, as its TLS certificate names it (`smtp.example.com`). */
  host?: string;
  /**
   * The address to connect to, when it differs from `host`: an app that
   * resolved `host` itself (to check it is a public address, say) connects to
   * that IP and still checks the certificate against `host`.
   */
  address?: string;
  /** 465 (TLS from the start), 587 or 25 (STARTTLS). Defaults by `secure`. */
  port?: number;
  /**
   * `true`: TLS from the first byte (port 465). `false`: plain, upgraded with
   * STARTTLS, which the driver requires (`requireTLS`) unless
   * `allowPlaintext` is set. Defaults to `port === 465`.
   */
  secure?: boolean;
  /** Sign in with these. Without them the server must accept mail unsigned. */
  auth?: { user: string; pass: string };
  /**
   * Send without TLS when the server offers no STARTTLS. Off by default:
   * the password and every message would cross the network readable.
   */
  allowPlaintext?: boolean;
  /** Milliseconds to wait for the connection, the greeting and each reply. Default 20 s. */
  timeoutMs?: number;
  /**
   * A pre-built transport (nodemailer's `createTransport(...)`, or a fake):
   * the driver then never imports nodemailer. Every option above is ignored.
   */
  transport?: SmtpTransportLike;
}

/**
 * Any SMTP server (an app owner's own mailbox provider, Postmark's or SES's
 * SMTP endpoint, a company relay).
 *
 * `nodemailer` is an optional peer dependency, loaded on the first send, so
 * apps that don't use SMTP never install it.
 *
 * - SMTP has no idempotency keys: `params.idempotencyKey` is ignored
 *   (`supportsIdempotencyKey` is `false`). Dedupe retries in the app.
 * - SMTP has no scheduled send: a `scheduledAt` is refused with an error.
 * - `id` is the Message-ID the message went out with.
 * - A connection is opened per send and closed after it: a driver can be made
 *   per app or per request without leaving sockets behind.
 */
export class SmtpDriver extends EmailDriver {
  override readonly provider = "smtp";
  override readonly supportsIdempotencyKey = false;

  constructor(private config: SmtpDriverConfig = {}) {
    super();
  }

  /** The nodemailer transport options for this config. */
  static transportOptions(config: SmtpDriverConfig) {
    const host = config.host ?? process.env.SMTP_HOST;
    if (!host) {
      throw new Error(
        "SmtpDriver needs a `host` (or SMTP_HOST), or a pre-built `transport`.",
      );
    }
    const port =
      config.port ??
      (process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : undefined);
    const secure = config.secure ?? port === 465;
    const timeout = config.timeoutMs ?? 20_000;
    const auth =
      config.auth ??
      (process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD ?? "" }
        : undefined);
    return {
      host: config.address ?? host,
      port: port ?? (secure ? 465 : 587),
      secure,
      requireTLS: !secure && !config.allowPlaintext,
      ...(auth ? { auth } : {}),
      // Connecting to an address, the certificate is still checked against the name.
      tls: { servername: host, minVersion: "TLSv1.2" as const },
      connectionTimeout: timeout,
      greetingTimeout: timeout,
      socketTimeout: timeout,
      // One message per connection: nothing pooled, nothing left open.
      pool: false,
    };
  }

  private async transport(): Promise<SmtpTransportLike> {
    if (this.config.transport) return this.config.transport;
    let nodemailer: any;
    try {
      // @ts-ignore - optional peer dependency, absent unless the app installs it
      nodemailer = await import("nodemailer");
    } catch {
      throw new Error(
        "SmtpDriver requires the 'nodemailer' package. Install it with `bun add nodemailer`, or pass a pre-built `transport`.",
      );
    }
    const create = nodemailer.createTransport ?? nodemailer.default?.createTransport;
    return create(SmtpDriver.transportOptions(this.config));
  }

  /** The message for `params`. */
  static toMessage(params: SendEmailParams): SmtpMessage {
    return {
      from: params.from,
      to: params.to,
      ...(params.cc?.length ? { cc: params.cc } : {}),
      ...(params.bcc?.length ? { bcc: params.bcc } : {}),
      ...(params.replyTo?.length ? { replyTo: params.replyTo } : {}),
      subject: params.subject,
      html: params.html,
      ...(params.text ? { text: params.text } : {}),
      ...(params.headers && Object.keys(params.headers).length
        ? { headers: params.headers }
        : {}),
      ...(params.attachments?.length
        ? {
            attachments: params.attachments.map((attachment) => ({
              filename: attachment.filename,
              content: attachment.content,
              ...(attachment.contentType ? { contentType: attachment.contentType } : {}),
            })),
          }
        : {}),
    };
  }

  /**
   * Connects, signs in and says goodbye without sending anything: whether the
   * server takes this config. Resolves `{ ok: true }` or the server's refusal.
   */
  async verify(): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const transport = await this.transport();
    try {
      await transport.verify?.();
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    } finally {
      if (!this.config.transport) transport.close?.();
    }
  }

  async send(params: SendEmailParams) {
    return (await this.deliver(params)).ok;
  }

  override async deliver(params: SendEmailParams): Promise<EmailDeliveryResult> {
    if (params.scheduledAt) {
      throw new Error(
        `SmtpDriver can't schedule a send (scheduledAt: "${params.scheduledAt}"): SMTP has no scheduled delivery. Send from a delayed job instead.`,
      );
    }
    const message = SmtpDriver.toMessage(params);
    const transport = await this.transport();
    try {
      const info = await transport.sendMail(message);
      return { ok: true, id: info?.messageId ?? null };
    } catch (error) {
      logDeliveryError(this.provider, error);
      return { ok: false, id: null, error };
    } finally {
      if (!this.config.transport) transport.close?.();
    }
  }
}
