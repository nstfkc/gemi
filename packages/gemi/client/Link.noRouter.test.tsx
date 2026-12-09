/** @vitest-environment node */
import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { Link } from "./Link";

// Component tests render links without `ClientRouterProvider`, so there is no
// current pathname. That rendered on 0.259.1 and threw on 0.260.0 (#1464).
describe("Link outside a router", () => {
  test("renders without a current pathname", () => {
    const html = renderToStaticMarkup(<Link href={"/a" as never}>a</Link>);

    expect(html).toContain('href="/a"');
    expect(html).toContain(">a</a>");
  });

  test("renders a parameterised link", () => {
    const html = renderToStaticMarkup(
      <Link href={"/u/:id" as never} params={{ id: "john@x.com" }}>
        John
      </Link>,
    );

    expect(html).toContain("John");
  });
});
