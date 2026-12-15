/**
 * Whether `hostname` is this machine: `localhost`, a `*.localhost` name, an
 * address in 127.0.0.0/8, or `::1`. A port is allowed and ignored, IPv6 with
 * or without brackets. Nothing on such a host is served over TLS by a proxy in
 * front, so a link to it is `http://`.
 */
export function isLoopbackHost(host: string): boolean {
  const hostname = parseHost(host)?.hostname;
  if (!hostname) {
    return false;
  }
  // A trailing dot is the same name, fully qualified.
  const name = hostname.replace(/\.$/, "");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    // `URL` has already turned `127.1` and `0x7f.1` into dotted decimal, and
    // `[0:0:0:0:0:0:0:1]` into `[::1]`.
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) ||
    name === "[::1]"
  );
}

/**
 * The origin of `host` (`"acme.example.com"`, `"acme.localhost:5173"`), with
 * the scheme a link to it should have: `http` for a loopback host, else
 * `scheme`, the scheme the caller is reached on. A port in `host` is kept,
 * unless it is the scheme's default.
 *
 * Throws when `host` is anything but a hostname with an optional port — a
 * scheme, path or credentials in it would otherwise send the link elsewhere.
 */
export function originFor(host: string, scheme: "http" | "https"): string {
  const parsed = parseHost(host);
  if (!parsed) {
    throw new Error(
      `"${host}" is not a hostname, so it has no origin. Give a bare host, optionally with a port — no scheme, path or credentials.`,
    );
  }
  const protocol = isLoopbackHost(parsed.host) ? "http" : scheme;
  return new URL(`${protocol}://${parsed.host}`).origin;
}

/** `value` as a URL host (`hostname[:port]`), or `null` if it is anything more. */
function parseHost(value: string): { host: string; hostname: string } | null {
  let trimmed = value.trim().toLowerCase();
  // A bare IPv6 address (`::1`) has no port: a URL needs it in brackets.
  if (!trimmed.startsWith("[") && (trimmed.match(/:/g)?.length ?? 0) > 1) {
    trimmed = `[${trimmed}]`;
  }
  // A scheme, path, query, fragment or credentials: not a host.
  if (!trimmed || /[\s/?#@\\]/.test(trimmed) || !URL.canParse(`http://${trimmed}`)) {
    return null;
  }
  const { hostname } = new URL(`http://${trimmed}`);
  // `URL` drops port 80 for http, but it is not the default for https, so the
  // port is taken from what was given.
  const port = /^(?:\[[^\]]*\]|[^:]*):(\d+)$/.exec(trimmed)?.[1];
  return { host: port ? `${hostname}:${Number(port)}` : hostname, hostname };
}
