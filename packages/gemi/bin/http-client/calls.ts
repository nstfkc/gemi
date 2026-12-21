import { camelCase, type Property, type TypeRef } from "../ai-client/model";
import type { HttpApiModel, HttpRouteModel } from "./model";

/** One generated function. Everything the two renderers must agree on is decided here. */
export type HttpCall = {
  method: HttpRouteModel["method"];
  name: string;
  /** Static path segments, before the trailing parameter. */
  segments: string[];
  /** The trailing path parameter's argument name. */
  param?: string;
  search?: { type: string; optional: boolean };
  body?: string;
  output: TypeRef;
  error?: string;
};

/** Path segments become nested namespaces, so `/admin/notes` reads `api.admin.notes`. */
export type HttpNamespace = {
  /** The property on the parent; the root has none. */
  name: string;
  type: string;
  calls: HttpCall[];
  children: HttpNamespace[];
};

export type HttpErrorType = {
  name: string;
  /** One entry per union variant, or a single one without a tag for a plain object. */
  statuses: { value?: string | boolean; type: string; status: number }[];
};

export type HttpCalls = {
  root: HttpNamespace;
  errors: HttpErrorType[];
  warnings: string[];
};

// A namespace never takes a function's name, even one its parent does not have
// yet: adding `GET /notes` must not rename what `/notes/list` generated. The
// others are the stored client, Swift's `self`, and `getClass()` on the JVM.
const RESERVED =
  "list get create post update patch delete client self class".split(" ");

/** Named from the route alone, so adding another route never renames this one. */
function callName(route: HttpRouteModel, item: boolean): string {
  switch (route.method) {
    case "GET":
      return !item && route.response.kind === "array" ? "list" : "get";
    case "POST":
      return item ? "post" : "create";
    case "PUT":
      return "update";
    default:
      return route.method.toLowerCase();
  }
}

/** Group the routes the native clients can call. The rest are left out with a warning. */
export function httpCalls(api: HttpApiModel): HttpCalls {
  const types = new Map(api.types.map((type) => [type.name, type]));
  const warnings: string[] = [];
  const errors = new Map<string, HttpErrorType>();

  function object(ref: {
    kind: string;
    name?: string;
  }): Property[] | undefined {
    const type = ref.kind === "named" ? types.get(ref.name!) : undefined;
    return type?.kind === "object" ? type.properties : undefined;
  }

  function queryValue(type: TypeRef): boolean {
    if (type.kind === "nullable") return queryValue(type.inner);
    if (type.kind === "named") return types.get(type.name)?.kind === "enum";
    return (
      type.kind === "string" ||
      type.kind === "number" ||
      type.kind === "boolean"
    );
  }

  /** A top-level literal has no native type of its own to hold its constraint. */
  function replyValue(type: { kind: string }): type is TypeRef {
    const ref = type as TypeRef;
    switch (ref.kind) {
      case "named":
        return true;
      case "array":
        return replyValue(ref.item);
      case "map":
        return replyValue(ref.value);
      case "nullable":
        return replyValue(ref.inner);
      case "string":
      case "number":
      case "boolean":
        return ref.literal === undefined;
      default:
        return false;
    }
  }

  function errorType(ref: TypeRef): HttpErrorType | undefined {
    if (ref.kind !== "named") return undefined;
    const type = types.get(ref.name)!;
    const variants =
      type.kind === "union"
        ? type.variants
        : [{ value: undefined, type: ref as TypeRef }];
    const statuses: HttpErrorType["statuses"] = [];
    for (const variant of variants) {
      const property = object(variant.type)?.find((p) => p.key === "status");
      const status =
        property?.type.kind === "number" ? property.type.literal : undefined;
      if (
        variant.type.kind !== "named" ||
        property?.optional ||
        status === undefined ||
        !Number.isInteger(status) ||
        status < 400 ||
        status > 599
      )
        return undefined;
      statuses.push({ value: variant.value, type: variant.type.name, status });
    }
    return { name: ref.name, statuses };
  }

  /** The call, or why there is none. */
  function call(route: HttpRouteModel): HttpCall | string {
    const segments = route.path.split("/").slice(1);
    const parameter = route.pathParameters.at(-1);
    if (parameter) segments.pop();
    if (
      route.pathParameters.length > 1 ||
      parameter?.optional ||
      parameter?.catchAll ||
      !segments.length ||
      !segments.every((part) => /^[a-zA-Z0-9_-]+$/.test(part))
    )
      return "only static segments and at most one trailing required :param are supported";
    if (parameter && route.params.kind !== "none") {
      const declared = object(route.params)?.find(
        (p) => p.key === parameter.name,
      );
      if (
        !declared ||
        declared.optional ||
        declared.type.kind !== "string" ||
        declared.type.literal
      )
        return `:${parameter.name} is not a required string`;
    }
    if (!replyValue(route.response))
      return `a ${route.response.kind} response is not supported`;

    const { location, type: input } = route.input;
    const properties = input.kind === "none" ? undefined : object(input);
    if (input.kind !== "none") {
      if (input.kind !== "named" || (location === "query" && !properties))
        return "the input is not an object";
      if (
        api.warnings.some((warning) => warning.startsWith(`${route.key} input`))
      )
        return "the input has a field with no JSON type";
      if (location === "query" && !properties!.every((p) => queryValue(p.type)))
        return "a search value is not a string, number, boolean or enum";
    }
    const error =
      route.error.kind === "never" ? undefined : errorType(route.error);
    if (route.error.kind !== "never" && !error)
      return "a typed error does not declare one HTTP error status";
    if (error) errors.set(error.name, error);

    let param = parameter && camelCase(parameter.name);
    if (param && ["body", "search", "client", "self"].includes(param))
      param += "2";
    const named = input.kind === "named" ? input.name : undefined;
    return {
      method: route.method,
      name: callName(route, Boolean(parameter)),
      segments,
      param,
      search:
        named && location === "query"
          ? { type: named, optional: properties!.every((p) => p.optional) }
          : undefined,
      body: named && location === "body" ? named : undefined,
      output: route.response,
      error: error?.name,
    };
  }

  const calls: HttpCall[] = [];
  const seen = new Set<string>();
  for (const route of api.routes) {
    const result = call(route);
    if (typeof result === "string") {
      warnings.push(`${route.key}: no native call, ${result}.`);
      continue;
    }
    // Two parameter names for one path: `/notes/:id` and `/notes/:slug`.
    const path = `${route.method}:${[...result.segments, result.param ? ":" : ""].join("/")}`;
    if (seen.has(path)) {
      warnings.push(
        `${route.key}: no native call, another route has the same path.`,
      );
      continue;
    }
    seen.add(path);
    calls.push(result);
  }

  function namespace(
    name: string,
    type: string,
    depth: number,
    within: HttpCall[],
  ): HttpNamespace {
    const bySegment = new Map<string, HttpCall[]>();
    for (const item of within) {
      const segment = item.segments[depth];
      if (segment !== undefined)
        bySegment.set(segment, [...(bySegment.get(segment) ?? []), item]);
    }
    const taken = new Set(RESERVED);
    const children = [...bySegment.keys()].sort().map((segment) => {
      const base = camelCase(segment);
      let child = base;
      for (let i = 2; taken.has(child); i++) child = base + i;
      taken.add(child);
      if (child !== base) {
        const path = bySegment.get(segment)![0]!.segments.slice(0, depth + 1);
        warnings.push(
          `/${path.join("/")}: namespace ${base} renamed to ${child}.`,
        );
      }
      const childType = child[0]!.toUpperCase() + child.slice(1) + "Routes";
      return namespace(child, childType, depth + 1, bySegment.get(segment)!);
    });
    return {
      name,
      type,
      calls: within.filter((item) => item.segments.length === depth),
      children,
    };
  }
  const root = namespace("", "", 0, calls);
  return { root, errors: [...errors.values()], warnings };
}
