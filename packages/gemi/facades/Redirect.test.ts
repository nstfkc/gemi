import { describe, expect, test } from "vitest";
import { Redirect } from "./Redirect";

/** The `Location` a `Redirect` throw carries, and the directive beside it. */
function locationOf(fn: () => void) {
  try {
    fn();
  } catch (error) {
    const payload = (error as { payload?: any }).payload;
    if (!payload) throw error;
    return {
      location: payload.view.headers.Location,
      directive: payload.api.directive.path,
      status: payload.view.status,
    };
  }
  throw new Error("Redirect did not throw");
}

describe("Redirect.to", () => {
  /**
   * `applyParams` strips a trailing slash, so the root collapsed to `""` and
   * the `filter(Boolean)` after it dropped the path altogether — an empty
   * `Location`. `Auth.intendedUrl()` returns `/` whenever there is no page to
   * go back to, which is the documented way to call this.
   */
  test("the root is a location, not an empty string", () => {
    const { location, directive } = locationOf(() => Redirect.to("/" as never));
    expect(location).toBe("/");
    expect(directive).toBe("/");
  });

  test("keeps an ordinary path and its query", () => {
    expect(locationOf(() => Redirect.to("/invoices" as never)).location).toBe("/invoices");
    expect(
      locationOf(() => Redirect.to("/invoices" as never, { search: { page: "2" } } as never))
        .location,
    ).toBe("/invoices?page=2");
  });
});

describe("Redirect.to with decoded route params (#1322)", () => {
  test("encodes each param back into its segment", () => {
    expect(
      locationOf(() => Redirect.to("/notes/:id/edit" as never, { params: { id: "a/b" } } as never))
        .location,
    ).toBe("/notes/a%2Fb/edit");
    expect(
      locationOf(() => Redirect.to("/notes/:id/edit" as never, { params: { id: "100%" } } as never))
        .location,
    ).toBe("/notes/100%25/edit");
  });
});


describe("Redirect.to status (#1440)", () => {
  test("defaults to 307", () => {
    expect(locationOf(() => Redirect.to("/invoices" as never)).status).toBe(307);
  });

  test("permanent: true answers 308", () => {
    const result = locationOf(() =>
      Redirect.to("/invoices" as never, { permanent: true } as never),
    );
    expect(result.status).toBe(308);
    expect(result.location).toBe("/invoices");
  });

  test("an explicit status wins over permanent", () => {
    expect(
      locationOf(() => Redirect.to("/invoices" as never, { permanent: true, status: 301 } as never))
        .status,
    ).toBe(301);
    expect(
      locationOf(() => Redirect.to("/invoices" as never, { status: 302 } as never)).status,
    ).toBe(302);
  });

  test("an undefined status falls back as if it were left out", () => {
    expect(
      locationOf(() =>
        Redirect.to("/invoices" as never, { permanent: true, status: undefined } as never),
      ).status,
    ).toBe(308);
  });
});
