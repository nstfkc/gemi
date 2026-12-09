/** What a failed send logs: closed fields only. */
export interface DeliveryErrorLogFields {
  provider: string;
  status?: number;
  name?: string;
  code?: string;
}

// Names and codes are short identifiers (`validation_error`, `RestError`,
// `EmailDroppedAllRecipientsSuppressed`). Anything else is free text and may
// carry an address, so it isn't logged.
const IDENTIFIER = /^[A-Za-z][\w.-]{0,63}$/;

function identifier(value: unknown) {
  return typeof value === "string" && IDENTIFIER.test(value)
    ? value
    : undefined;
}

function statusOf(error: Record<string, unknown>) {
  const response = error.response as Record<string, unknown> | undefined;
  for (const value of [error.statusCode, error.status, response?.status]) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return undefined;
}

/**
 * The closed fields of a provider error: HTTP status, error name and code.
 * Never the message, details or anything else the provider put on it — those
 * can quote the recipient's address.
 */
export function deliveryErrorLogFields(
  provider: string,
  error: unknown,
): DeliveryErrorLogFields {
  const fields: DeliveryErrorLogFields = { provider };
  if (!error || typeof error !== "object") return fields;
  const record = error as Record<string, unknown>;
  const status = statusOf(record);
  const name = identifier(record.name);
  const code = identifier(record.code);
  if (status !== undefined) fields.status = status;
  if (name) fields.name = name;
  if (code) fields.code = code;
  return fields;
}

/**
 * Logs a failed send without the provider's message. The full error still
 * goes back to the caller on the delivery result.
 */
export function logDeliveryError(provider: string, error: unknown) {
  console.error(
    "[gemi] Email delivery failed",
    deliveryErrorLogFields(provider, error),
  );
}
