import { createHash } from "node:crypto";

import type { McpCaller } from "../McpRegistry";
import { isObject } from "./protocol";

/** MCP's skills extension (#1533): Agent Skills a client loads when it needs them. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/**
 * One skill `route.mcp.remote.skills` offers a caller: a directory with a
 * `SKILL.md` (the instructions) and whatever files those refer to.
 */
export type McpSkill = {
  /** Lower-case letters, digits and single hyphens, at most 64: `"import-products"`. */
  name: string;
  /** What it is for and when to use it: all a client reads before it loads the skill. At most 1024 characters. */
  description: string;
  /**
   * The files' text by their path in the skill: `"SKILL.md"` (required),
   * `"references/fields.md"`. `SKILL.md` may leave out its YAML frontmatter,
   * and gemi writes one with `name` and `description`; one that has it (for
   * `license`, `metadata`, …) must give the same two there.
   */
  files: Record<string, string>;
};

/** `route.mcp.remote.skills`: the skills a caller is offered. */
export type McpSkills = (caller: McpCaller) => McpSkill[] | Promise<McpSkill[]>;

/** A skill ready to serve: its entry in `skills/list`, and its files by URI. */
export type ServedSkill = {
  uri: string;
  entry: { uri: string; frontmatter: Record<string, unknown>; resources: { uri: string; digest: string; size: number }[] };
  files: Map<string, { text: string; mimeType: string }>;
};

const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_DESCRIPTION = 1024;
/** The extension's own limits for one skill. */
const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  md: "text/markdown",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  html: "text/html",
  css: "text/css",
  csv: "text/csv",
  xml: "application/xml",
  svg: "image/svg+xml",
  js: "text/javascript",
};

/**
 * The app's skills, checked and ready to serve. The digests are of the bytes
 * `resources/read` answers, so both are always made here, from one answer of
 * `skills(caller)`. Throws, for the log, on a skill no client could load.
 */
export function servedSkills(skills: unknown): ServedSkill[] {
  if (!Array.isArray(skills)) throw new Error("skills() must answer an array of skills.");
  const names = new Set<string>();
  return skills.map((skill) => {
    const served = servedSkill(skill);
    const name = (skill as McpSkill).name;
    if (names.has(name)) throw new Error(`two skills are named "${name}".`);
    names.add(name);
    return served;
  });
}

function servedSkill(skill: unknown): ServedSkill {
  if (!isObject(skill)) throw new Error("a skill must be an object.");
  const { name, description, files } = skill;
  if (typeof name !== "string" || !SKILL_NAME.test(name)) {
    throw new Error(`${JSON.stringify(name)} is not a skill name: lower-case letters, digits and single hyphens, at most 64.`);
  }
  const at = `the skill "${name}"`;
  if (typeof description !== "string" || description.trim() === "" || description.length > MAX_DESCRIPTION) {
    throw new Error(`${at} needs a description of 1 to ${MAX_DESCRIPTION} characters.`);
  }
  if (!isObject(files) || !Object.hasOwn(files, "SKILL.md")) throw new Error(`${at} needs a "SKILL.md" in its files.`);
  const paths = Object.keys(files);
  if (paths.length > MAX_FILES) throw new Error(`${at} has more than ${MAX_FILES} files.`);

  const root = `skill://${name}/`;
  const served: ServedSkill["files"] = new Map();
  const resources: ServedSkill["entry"]["resources"] = [];
  let frontmatter: Record<string, unknown> = {};
  let total = 0;
  for (const path of paths) {
    const given = files[path];
    if (typeof given !== "string") throw new Error(`${at}: "${path}" must be the file's text.`);
    let text = given;
    if (path.split("/").some((part) => part === "" || part === "." || part === "..") || path.includes("\\")) {
      throw new Error(`${at}: "${path}" is not a path inside the skill, like "references/fields.md".`);
    }
    if (path === "SKILL.md") ({ text, frontmatter } = withFrontmatter(at, name, description, text));
    const bytes = Buffer.from(text, "utf8");
    total += bytes.byteLength;
    if (total > MAX_BYTES) throw new Error(`${at} is larger than ${MAX_BYTES} bytes.`);
    const uri = root + path.split("/").map(encodeURIComponent).join("/");
    const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase() ?? "";
    served.set(uri, { text, mimeType: MIME_TYPES[extension] ?? "text/plain" });
    resources.push({
      uri,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.byteLength,
    });
  }
  const uri = `${root}SKILL.md`;
  return { uri, entry: { uri, frontmatter, resources }, files: served };
}

/**
 * `SKILL.md` with its frontmatter, and that frontmatter as JSON: a client
 * compares the two field by field, so the listed one is always read from the
 * text that is served.
 */
function withFrontmatter(at: string, name: string, description: string, text: string) {
  // A JSON string is a YAML one, whatever the words are.
  const whole = /^---\r?\n/.test(text)
    ? text
    : `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${text}`;
  const block = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(whole);
  if (!block) throw new Error(`${at}: its SKILL.md opens a frontmatter ("---") it does not close.`);
  const frontmatter: unknown = Bun.YAML.parse(block[1]);
  if (!isObject(frontmatter)) throw new Error(`${at}: the frontmatter of its SKILL.md is not a set of fields.`);
  if (frontmatter.name !== name) {
    throw new Error(`${at}: its SKILL.md names it ${JSON.stringify(frontmatter.name)}.`);
  }
  if (typeof frontmatter.description !== "string" || frontmatter.description.trim() !== description.trim()) {
    throw new Error(`${at}: its SKILL.md has another description. Give the same one, or leave the frontmatter out.`);
  }
  return { text: whole, frontmatter };
}
