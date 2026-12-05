import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse, print } from "recast";
import { builders } from "ast-types";

/**
 * The files `customRequestParser` is applied to: `/http/controllers/` and
 * `/http/routes/` (`.ts`/`.tsx`), matched on the resolved absolute path. Shared
 * by the Bun plugin (`gemi/bun/plugin`) and the Vite plugin for tests
 * (`gemi/vitest`), so both rewrite exactly the same files.
 */
export const CUSTOM_REQUEST_FILTER = /[\\/]http[\\/](controllers|routes)[\\/].+\.tsx?$/;

/**
 * Resolves an import specifier, as written in `importer`, to an absolute file
 * path. Returns `null` (or throws) when it can't.
 */
export type ResolveImport = (
  specifier: string,
  importer: string,
) => string | null | undefined | Promise<string | null | undefined>;

export interface CustomRequestParserOptions {
  /** Absolute path of the file being transformed. Needed to follow imports. */
  path?: string;
  /** Defaults to `Bun.resolveSync` when running under Bun. */
  resolve?: ResolveImport;
}

/**
 * Whether a parameter's type is a request class:
 * - `request`: `HttpRequest` or a class that extends it,
 * - `other`: a type alias, an interface, an enum, a class that doesn't extend
 *   `HttpRequest`, anything that has no value to `new`,
 * - `unknown`: a class whose ancestry we can't follow, an import we can't
 *   resolve, a name that is neither declared nor imported in the file.
 *   Rewritten, as before, so a request class we can't see into keeps working:
 *   only a type we positively know isn't a request is left alone.
 */
type RequestKind = "request" | "other" | "unknown";

type LocalBinding = { kind: "class"; superClass: any } | { kind: "other" };
type ImportBinding = { source: string; imported: string };
type ExportBinding =
  | { local: string }
  | { source: string; imported: string };

interface ModuleInfo {
  path: string | undefined;
  locals: Map<string, LocalBinding>;
  imports: Map<string, ImportBinding>;
  exports: Map<string, ExportBinding>;
  exportAll: string[];
}

function isGemiSpecifier(source: string) {
  return source === "gemi" || source.startsWith("gemi/");
}

function collectModuleInfo(program: any, path: string | undefined): ModuleInfo {
  const info: ModuleInfo = {
    path,
    locals: new Map(),
    imports: new Map(),
    exports: new Map(),
    exportAll: [],
  };

  // Records a declaration and returns the names it declares.
  // Not called `declare`: Bun 1.3 drops a `declare(x);` statement as if it
  // were a TypeScript `declare` declaration.
  function recordDeclaration(node: any): string[] {
    if (!node) {
      return [];
    }
    switch (node.type) {
      case "ClassDeclaration":
        if (node.id?.name) {
          info.locals.set(node.id.name, {
            kind: "class",
            superClass: node.superClass ?? null,
          });
          return [node.id.name];
        }
        return [];
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
      case "TSEnumDeclaration":
      case "FunctionDeclaration":
      case "TSDeclareFunction":
        if (node.id?.name) {
          info.locals.set(node.id.name, { kind: "other" });
          return [node.id.name];
        }
        return [];
      case "VariableDeclaration": {
        const names: string[] = [];
        for (const declarator of node.declarations ?? []) {
          const name = declarator.id?.name;
          if (!name) {
            continue;
          }
          names.push(name);
          const init = declarator.init;
          info.locals.set(
            name,
            init?.type === "ClassExpression"
              ? { kind: "class", superClass: init.superClass ?? null }
              : { kind: "other" },
          );
        }
        return names;
      }
      default:
        return [];
    }
  }

  for (const node of program.body ?? []) {
    switch (node?.type) {
      case "ImportDeclaration":
        for (const specifier of node.specifiers ?? []) {
          const local = specifier.local?.name;
          if (!local) {
            continue;
          }
          if (specifier.type === "ImportDefaultSpecifier") {
            info.imports.set(local, { source: node.source.value, imported: "default" });
          } else if (specifier.type === "ImportSpecifier") {
            info.imports.set(local, {
              source: node.source.value,
              imported: specifier.imported?.name ?? specifier.imported?.value,
            });
          }
        }
        break;
      case "ExportNamedDeclaration":
        for (const name of recordDeclaration(node.declaration)) {
          info.exports.set(name, { local: name });
        }
        for (const specifier of node.specifiers ?? []) {
          const exported = specifier.exported?.name ?? specifier.exported?.value;
          const local = specifier.local?.name ?? specifier.local?.value;
          if (!exported || !local) {
            continue;
          }
          info.exports.set(
            exported,
            node.source
              ? { source: node.source.value, imported: local }
              : { local },
          );
        }
        break;
      case "ExportDefaultDeclaration": {
        const declaration = node.declaration;
        if (declaration?.type === "Identifier") {
          info.exports.set("default", { local: declaration.name });
        } else if (declaration?.type === "ClassDeclaration" && !declaration.id) {
          info.locals.set("default", {
            kind: "class",
            superClass: declaration.superClass ?? null,
          });
          info.exports.set("default", { local: "default" });
        } else {
          const [name] = recordDeclaration(declaration);
          if (name) {
            info.exports.set("default", { local: name });
          } else {
            info.locals.set("default", { kind: "other" });
            info.exports.set("default", { local: "default" });
          }
        }
        break;
      }
      case "ExportAllDeclaration":
        if (!node.exported && node.source) {
          info.exportAll.push(node.source.value);
        }
        break;
      default:
        recordDeclaration(node);
    }
  }

  return info;
}

const moduleCache = new Map<string, { source: string; info: ModuleInfo | null }>();

async function loadModuleInfo(path: string): Promise<ModuleInfo | null> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const cached = moduleCache.get(path);
  if (cached && cached.source === source) {
    return cached.info;
  }
  let info: ModuleInfo | null = null;
  try {
    const { parser } = await import("recast/parsers/babel.js");
    const ast = parser.parse(source, {
      sourceType: "module",
      allowImportExportEverywhere: true,
      plugins: [
        ["typescript", { dts: path.endsWith(".d.ts") }],
        "jsx",
        "decorators-legacy",
      ],
    } as any);
    info = collectModuleInfo(ast.program, path);
  } catch {
    info = null;
  }
  moduleCache.set(path, { source, info });
  return info;
}

const defaultResolve: ResolveImport = (specifier, importer) => {
  const bun = (globalThis as any).Bun;
  if (!bun?.resolveSync) {
    return null;
  }
  return bun.resolveSync(specifier, dirname(importer));
};

export async function customRequestParser(
  original: string,
  options: CustomRequestParserOptions = {},
) {
  const resolveImport = options.resolve ?? defaultResolve;

  // Every identifier we turn from a type annotation into a `new X()` default
  // value. Their imports have to survive as value imports.
  const promotedToValue = new Set<string>();

  async function resolveFrom(
    specifier: string,
    importer: string | undefined,
  ): Promise<ModuleInfo | null> {
    if (!importer) {
      return null;
    }
    let resolved: string | null | undefined;
    try {
      resolved = await resolveImport(specifier, importer);
    } catch {
      return null;
    }
    if (!resolved || resolved.startsWith("\0")) {
      return null;
    }
    return loadModuleInfo(resolved.split("?", 1)[0]);
  }

  async function classifyExport(
    name: string,
    module: ModuleInfo,
    seen: Set<string>,
  ): Promise<RequestKind | "missing"> {
    const key = `${module.path}#${name}`;
    if (seen.has(key)) {
      return "unknown";
    }
    seen.add(key);

    const binding = module.exports.get(name);
    if (binding && "local" in binding) {
      return classifyName(binding.local, module, seen);
    }
    if (binding && "source" in binding) {
      if (isGemiSpecifier(binding.source) && binding.imported === "HttpRequest") {
        return "request";
      }
      const target = await resolveFrom(binding.source, module.path);
      if (!target) {
        return "unknown";
      }
      const kind = await classifyExport(binding.imported, target, seen);
      return kind === "missing" ? "unknown" : kind;
    }
    if (name !== "default") {
      for (const source of module.exportAll) {
        const target = await resolveFrom(source, module.path);
        if (!target) {
          return "unknown";
        }
        const kind = await classifyExport(name, target, seen);
        if (kind !== "missing") {
          return kind;
        }
      }
    }
    return "missing";
  }

  // What `name`, as seen from `module`, refers to.
  async function classifyName(
    name: string,
    module: ModuleInfo,
    seen: Set<string>,
  ): Promise<RequestKind> {
    const local = module.locals.get(name);
    if (local) {
      if (local.kind !== "class") {
        return "other";
      }
      if (name === "HttpRequest") {
        return "request";
      }
      const superClass = local.superClass;
      if (!superClass) {
        return "other";
      }
      if (superClass.type !== "Identifier") {
        // `extends mixin(Base)`, `extends ns.Base`: can't follow it.
        return "unknown";
      }
      return classifyName(superClass.name, module, seen);
    }

    const imported = module.imports.get(name);
    if (imported) {
      if (isGemiSpecifier(imported.source) && imported.imported === "HttpRequest") {
        return "request";
      }
      const target = await resolveFrom(imported.source, module.path);
      if (!target) {
        return "unknown";
      }
      const kind = await classifyExport(imported.imported, target, seen);
      return kind === "missing" ? "unknown" : kind;
    }

    // Neither declared nor imported here: a global, or something this
    // analysis missed. Rewritten, as before.
    return name === "HttpRequest" ? "request" : "unknown";
  }

  let fileInfo: ModuleInfo;

  // The type name of a request param, or "" when the param must stay as is.
  async function requestTypeName(param: any): Promise<string> {
    if (param?.type !== "Identifier") {
      return "";
    }
    const typeName = param.typeAnnotation?.typeAnnotation?.typeName;
    if (param.typeAnnotation?.typeAnnotation?.type !== "TSTypeReference") {
      return "";
    }
    if (typeName?.type !== "Identifier" || !typeName.name) {
      return "";
    }
    const kind = await classifyName(typeName.name, fileInfo, new Set());
    return kind === "other" ? "" : typeName.name;
  }

  function isExportedControllerClassDeclaration(body: any) {
    return (
      (body.type === "ExportNamedDeclaration" ||
        body.type === "ExportDefaultDeclaration") &&
      body.declaration?.type === "ClassDeclaration" &&
      (body.declaration.superClass?.name === "Controller" ||
        body.declaration.superClass?.name === "ResourceController")
    );
  }

  function isController(body: any) {
    return (
      body.type === "ClassDeclaration" &&
      (body.superClass?.name === "Controller" ||
        body.superClass?.name === "ResourceController")
    );
  }

  function isRouterClassDeclaration(body: any) {
    return (
      body.type === "ClassDeclaration" &&
      (body.superClass?.name === "ApiRouter" ||
        body.superClass?.name === "ViewRouter")
    );
  }

  function isRouterExportedClassDeclaration(body: any) {
    return (
      (body.type === "ExportNamedDeclaration" ||
        body.type === "ExportDefaultDeclaration") &&
      body.declaration?.type === "ClassDeclaration" &&
      (body.declaration.superClass?.name === "ApiRouter" ||
        body.declaration.superClass?.name === "ViewRouter")
    );
  }

  async function controllerBodyParser(body: any) {
    for (const node of body.body) {
      if (node.type === "ClassMethod") {
        if (node.params.length === 0) {
          continue;
        }
        if (
          node.accessibility === "private" ||
          node.accessibility === "protected"
        ) {
          continue;
        }

        const paramName = node.params[0].name;
        const reqName = await requestTypeName(node.params[0]);
        if (reqName === "") {
          continue;
        }

        const left = builders.identifier(paramName);
        const right = builders.newExpression(builders.identifier(reqName), []);
        const _node = builders.assignmentPattern(left, right);
        node.params[0] = _node;
        promotedToValue.add(reqName);
      }
    }
  }

  async function apiRouterParser(body: any) {
    for (const node of body) {
      if (
        node.key.name === "routes" &&
        node.value.type === "ObjectExpression"
      ) {
        for (const property of node.value.properties) {
          if (property?.value?.type === "Identifier") {
            continue;
          }

          const args =
            property?.value?.callee?.object?.arguments ??
            property?.value?.arguments;

          for (const arg of args ?? []) {
            if (
              !(
                arg.type === "ArrowFunctionExpression" ||
                arg.type === "FunctionExpression"
              )
            ) {
              continue;
            }

            const [param] = arg.params;

            if (!param) {
              continue;
            }

            const reqName = await requestTypeName(param);
            if (reqName === "") {
              continue;
            }
            const name = param.name;
            const left = builders.identifier(name);
            const right = builders.newExpression(
              builders.identifier(reqName),
              [],
            );
            const _node = builders.assignmentPattern(left, right);
            arg.params[0] = _node;
            promotedToValue.add(reqName);
          }
        }
      }
    }
  }

  // A param annotated as `req: HttpRequest` becomes `req = new HttpRequest()`,
  // so a type-only import of it would be stripped by the transpiler and leave a
  // dangling reference. Turn those imports into value imports.
  function promoteTypeOnlyImports(body: any[]) {
    for (const node of body) {
      if (node?.type !== "ImportDeclaration") {
        continue;
      }

      const specifiers = node.specifiers ?? [];
      const isNeeded = (specifier: any) =>
        promotedToValue.has(specifier.local?.name ?? specifier.imported?.name);

      if (node.importKind === "type") {
        if (!specifiers.some(isNeeded)) {
          continue;
        }
        // `import type { A, B }` -> `import { A, type B }`, keeping the
        // untouched specifiers type-only.
        node.importKind = "value";
        for (const specifier of specifiers) {
          if (!isNeeded(specifier)) {
            specifier.importKind = "type";
          }
        }
        continue;
      }

      for (const specifier of specifiers) {
        if (specifier.importKind === "type" && isNeeded(specifier)) {
          specifier.importKind = "value";
        }
      }
    }
  }

  const orgFile = await parse(original, {
    parser: await import("recast/parsers/typescript.js"),
  });
  fileInfo = collectModuleInfo(orgFile.program, options.path);

  for (const body of orgFile.program.body) {
    if (!body || body?.type === "ImportDeclaration") {
      continue;
    }

    if (isExportedControllerClassDeclaration(body)) {
      await controllerBodyParser(body.declaration.body);
      continue;
    }

    if (isController(body)) {
      await controllerBodyParser(body.body);
      continue;
    }

    if (isRouterClassDeclaration(body)) {
      await apiRouterParser(body.body.body);
      continue;
    }

    if (isRouterExportedClassDeclaration(body)) {
      await apiRouterParser(body.declaration.body.body);
      continue;
    }
  }
  promoteTypeOnlyImports(orgFile.program.body);

  return print(orgFile).code;
}
