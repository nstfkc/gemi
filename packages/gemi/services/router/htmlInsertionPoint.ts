/**
 * Tracks where an HTML byte stream *is* — mid-tag, inside a comment, inside a
 * `<script>` body, or between elements — so the stream injector only splices a
 * payload script in at a point the parser will read it as markup (#404).
 *
 * React's SSR stream copies into a fixed 2048-byte view and enqueues it when
 * full, so its chunk boundaries fall at arbitrary byte offsets — routinely
 * inside a tag. Splicing at one produced
 *
 *   <link rel="modulepre<script>(self.__GEMI_STREAM__=…)…</script>load" href="…"/>
 *
 * where the push script is swallowed as `<link>` attributes (so the payload
 * never reaches the client), the tail leaks as text, and the modulepreload is
 * lost.
 *
 * This is a byte scanner, not an HTML parser: it answers one question, "would a
 * `<script>` spliced here be parsed as markup and executed", and it only has to
 * be conservative in one direction. Reporting "not safe" when a splice would in
 * fact have been legal just defers the payload to the next opportunity;
 * reporting "safe" when it isn't is the bug. Ambiguous constructs therefore
 * resolve to *unsafe*.
 *
 * Tokenizer state alone does not answer that question, because two regions are
 * in DATA yet swallow a script at tree-construction time:
 *
 * - `<template>`. Its content is parsed into a `DocumentFragment`, where a
 *   script never runs. This is not hypothetical on this code path: React emits
 *   `<template id="B:n"></template>` for every Suspense boundary, so a view
 *   boundary landing inside that ~19-byte start tag would put the payload
 *   somewhere it is silently dropped — #404's outcome by another route.
 * - Foreign content. Inside `<math>` a spliced `<script>` lands in the MathML
 *   namespace as an unknown element and never runs. `<svg>` is the benign half
 *   of the same divergence — an SVG script *does* execute — but it costs
 *   nothing to sit out both.
 *
 * So the scanner also counts template and foreign-content nesting, and reports
 * safe only at depth zero.
 *
 * Executing is not enough, though: the document is hydrated, and hydration
 * walks the server's DOM child by child. A script that lands between two
 * siblings React rendered is read as a node React did not render ("Hydration
 * failed… expected <style>, found <script>"), and React regenerates that whole
 * tree on the client. React steps over nodes it does not expect in exactly
 * one kind of place: the children of the root and of the singletons `<html>`,
 * `<head>` and `<body>`, provided they are not inside a Suspense or Activity
 * boundary's comment range (a boundary's content is hydrated like any other
 * element's). `isHydrationSafe` is that stricter answer, and it is the one
 * `scanToInsertionPoint` stops at. React's own streamed output stays out of
 * the tree in the same way — every `<div hidden id="S:n">` segment and every
 * reveal script is a child of `<body>` — so a payload deferred to one of these
 * points still goes out ahead of the reveal that needs it.
 *
 * Scanning bytes rather than decoded text is sound because every byte it keys
 * on (`<`, `>`, `"`, `'`, `/`, `!`, `-`) is ASCII, and no ASCII byte can appear
 * inside a multi-byte UTF-8 sequence. A chunk that splits a character mid-way
 * is therefore harmless.
 */

const TAB = 9;
const LF = 10;
const FF = 12;
const CR = 13;
const SPACE = 32;
const BANG = 33;
const DQUOTE = 34;
const SQUOTE = 39;
const DASH = 45;
const SLASH = 47;
const LT = 60;
const GT = 62;
const QUESTION = 63;

/**
 * Elements whose content is raw text or RCDATA — everything until the matching
 * end tag is text, so a `<script>` spliced inside one is never executed.
 * `<noscript>` is raw text exactly when scripting is enabled, which is the case
 * that matters here. `<plaintext>` is deliberately absent: it has no end tag,
 * so treating it as raw text would stall every later payload, and React never
 * emits it.
 */
const RAW_TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);

/**
 * Roots of a foreign-content subtree. Everything inside is built in the SVG or
 * MathML namespace rather than the HTML one.
 */
const FOREIGN_ROOTS = new Set(["svg", "math"]);

/**
 * Elements with no end tag: they never contain anything, so they never put a
 * splice point inside a hydrated element.
 */
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * The parents whose stray children hydration skips. Their tags open and close
 * without changing the nesting the hydration check counts.
 */
const SINGLETONS = new Set(["html", "head", "body"]);

type State =
  | "data"
  | "tagOpen"
  | "endTagOpen"
  | "tagName"
  | "inTag"
  | "attrDouble"
  | "attrSingle"
  | "bang"
  | "bogus"
  | "comment"
  | "rawText";

function isWhitespace(byte: number): boolean {
  return (
    byte === SPACE || byte === TAB || byte === LF || byte === FF || byte === CR
  );
}

function isAsciiAlpha(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);
}

/** ASCII lower-case; tag names are compared case-insensitively. */
function toLower(byte: number): number {
  return byte >= 65 && byte <= 90 ? byte + 32 : byte;
}

export interface HtmlInsertionScanner {
  /**
   * Consume `chunk`, stopping at the first byte offset that is
   * hydration-safe (see `isHydrationSafe`), and return that offset. Returns
   * `chunk.length` if the whole chunk was consumed without reaching one — the
   * caller then forwards it whole and asks again with the next one.
   *
   * The scanner's state always reflects exactly the bytes it consumed, so a
   * caller that stops short resumes by calling again with the remainder.
   */
  scanToInsertionPoint(chunk: Uint8Array): number;
  /** Consume `chunk` whole, for bytes forwarded without looking for a splice. */
  write(chunk: Uint8Array): void;
  /**
   * As of every byte consumed so far, would a `<script>` appended here be
   * parsed as an executable HTML script element?
   */
  isSafe(): boolean;
  /**
   * `isSafe`, and also out of hydration's way: a child of the root or of
   * `<html>`, `<head>` or `<body>`, outside every Suspense or Activity
   * boundary. The only points `scanToInsertionPoint` stops at.
   */
  isHydrationSafe(): boolean;
}

export function createHtmlInsertionScanner(): HtmlInsertionScanner {
  let state: State = "data";
  /** Accumulated name of the tag currently being read. */
  let tagName = "";
  let isEndTag = false;
  /** `"</" + name` for the raw-text element being scanned past. */
  let closeSequence = "";
  /** How much of `closeSequence` the raw-text scan has matched so far. */
  let closeMatched = 0;
  /** Consecutive `-` bytes: two after `<!` open a comment, two before `>` close one. */
  let dashes = 0;
  /** Did the tag being read end with `/>`? Only meaningful in foreign content. */
  let selfClosing = false;
  /** Open `<template>` elements: their content is inert to a script. */
  let templateDepth = 0;
  /** Open `<svg>`/`<math>` elements: their content is not in the HTML namespace. */
  let foreignDepth = 0;
  /**
   * Open elements other than the singletons: past any of them, a spliced
   * script is a child hydration does not skip. Raw-text elements are left out —
   * their content is scanned past whole, so they never hold a splice point.
   */
  let elementDepth = 0;
  /** Open `<!--$…-->`/`<!--&-->` ranges: React hydrates their content as a tree. */
  let boundaryDepth = 0;
  /** The first bytes of the comment being read, enough to tell React's markers. */
  let commentHead = "";

  const isSafe = () =>
    state === "data" && templateDepth === 0 && foreignDepth === 0;

  const isHydrationSafe = () => isSafe() && elementDepth === 0 && boundaryDepth === 0;

  /**
   * React's boundary markers: `<!--$-->`, `<!--$?-->`, `<!--$!-->` (and any
   * later `$` variant) open a Suspense boundary, `<!--/$-->` closes one; `&`
   * and `/&` are the same for Activity. Anything else — the `<!-- -->` text
   * separators among them — leaves the count alone.
   */
  const finishComment = () => {
    const c0 = commentHead[0];
    if (c0 === "$" || c0 === "&") {
      boundaryDepth += 1;
    } else if (c0 === "/" && (commentHead[1] === "$" || commentHead[1] === "&")) {
      boundaryDepth = Math.max(0, boundaryDepth - 1);
    }
    commentHead = "";
  };

  const finishTag = () => {
    if (!isEndTag && RAW_TEXT_ELEMENTS.has(tagName)) {
      // A raw-text element's content is text, so nothing may be spliced into
      // it. `<script/>` does not self-close in HTML — browsers open a script
      // element either way — so the end tag is what gets us out.
      state = "rawText";
      closeSequence = `</${tagName}`;
      closeMatched = 0;
      tagName = "";
      return;
    }
    state = "data";
    // The empty name is the tail of a raw-text end tag (`</script >`): its
    // element was never counted. Foreign content honours `/>`; HTML does not.
    if (tagName !== "" && !SINGLETONS.has(tagName) && !VOID_ELEMENTS.has(tagName)) {
      if (isEndTag) {
        elementDepth = Math.max(0, elementDepth - 1);
      } else if (!(selfClosing && (foreignDepth > 0 || FOREIGN_ROOTS.has(tagName)))) {
        elementDepth += 1;
      }
    }
    if (tagName === "template") {
      // `<template/>` is not self-closing in the HTML namespace, so the flag is
      // only honoured for the foreign roots below.
      if (isEndTag) templateDepth = Math.max(0, templateDepth - 1);
      else templateDepth += 1;
    } else if (FOREIGN_ROOTS.has(tagName)) {
      if (isEndTag) foreignDepth = Math.max(0, foreignDepth - 1);
      else if (!selfClosing) foreignDepth += 1;
    }
    tagName = "";
  };

  const step = (byte: number) => {
    switch (state) {
      case "data":
        if (byte === LT) state = "tagOpen";
        return;

      case "tagOpen":
        if (byte === BANG) {
          state = "bang";
          dashes = 0;
        } else if (byte === SLASH) {
          state = "endTagOpen";
        } else if (isAsciiAlpha(byte)) {
          state = "tagName";
          isEndTag = false;
          selfClosing = false;
          tagName = String.fromCharCode(toLower(byte));
        } else if (byte === QUESTION) {
          // A bogus comment: consumed to the next `>`.
          state = "bogus";
        } else if (byte === LT) {
          // `<<` — the second `<` is the one that opens a tag.
          state = "tagOpen";
        } else {
          // `<` followed by anything else is literal text.
          state = "data";
        }
        return;

      case "endTagOpen":
        if (isAsciiAlpha(byte)) {
          state = "tagName";
          isEndTag = true;
          selfClosing = false;
          tagName = String.fromCharCode(toLower(byte));
        } else if (byte === GT) {
          state = "data";
        } else {
          state = "bogus";
        }
        return;

      case "tagName":
        if (isWhitespace(byte) || byte === SLASH) {
          state = "inTag";
          selfClosing = byte === SLASH;
        } else if (byte === GT) {
          finishTag();
        } else {
          tagName += String.fromCharCode(toLower(byte));
        }
        return;

      case "inTag":
        if (byte === GT) {
          finishTag();
          return;
        }
        // Only `/` immediately before `>` self-closes; `/ >` does not.
        selfClosing = byte === SLASH;
        if (byte === DQUOTE) state = "attrDouble";
        else if (byte === SQUOTE) state = "attrSingle";
        return;

      case "attrDouble":
        if (byte === DQUOTE) state = "inTag";
        selfClosing = false;
        return;

      case "attrSingle":
        if (byte === SQUOTE) state = "inTag";
        selfClosing = false;
        return;

      case "bang":
        // `<!--` opens a comment; `<!DOCTYPE …` and anything else runs to `>`.
        if (byte === DASH) {
          dashes += 1;
          if (dashes === 2) {
            state = "comment";
            dashes = 0;
            commentHead = "";
          }
        } else if (byte === GT) {
          state = "data";
        } else {
          state = "bogus";
        }
        return;

      case "bogus":
        if (byte === GT) state = "data";
        return;

      case "comment":
        if (commentHead.length < 2) {
          commentHead += String.fromCharCode(byte);
        }
        if (byte === DASH) {
          // `--->` closes too, so the count saturates rather than resetting.
          dashes = dashes < 2 ? dashes + 1 : 2;
        } else if (byte === GT && dashes >= 2) {
          state = "data";
          dashes = 0;
          finishComment();
        } else {
          dashes = 0;
        }
        return;

      case "rawText": {
        if (closeMatched < closeSequence.length) {
          if (toLower(byte) === closeSequence.charCodeAt(closeMatched)) {
            closeMatched += 1;
          } else {
            // `<` only ever appears at index 0 of `</name`, so a mismatch can
            // only restart the match on a `<`.
            closeMatched = byte === LT ? 1 : 0;
          }
          return;
        }
        // `</name` only ends the element when a tag-name delimiter follows —
        // `</scriptx>` is text, not an end tag.
        if (byte === GT) {
          state = "data";
          tagName = "";
        } else if (isWhitespace(byte) || byte === SLASH) {
          state = "inTag";
          tagName = "";
        } else {
          closeMatched = byte === LT ? 1 : 0;
        }
        return;
      }
    }
  };

  return {
    scanToInsertionPoint(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        if (isHydrationSafe()) return i;
        step(chunk[i]!);
      }
      return chunk.length;
    },
    write(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        step(chunk[i]!);
      }
    },
    isSafe,
    isHydrationSafe,
  };
}
