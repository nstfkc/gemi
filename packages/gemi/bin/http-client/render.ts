import {
  escape as kotlinEscape,
  invalidPackage,
  kotlinString,
  kotlinType,
  renderClass,
  renderEnum as kotlinEnum,
  renderUnion as kotlinUnion,
} from "../ai-client/kotlin";
import {
  pascalCase,
  type NamedType,
  type Property,
  type TypeRef,
} from "../ai-client/model";
import {
  caseIdentifiers,
  escape as swiftEscape,
  renderStruct,
  renderEnum as swiftEnum,
  renderUnion as swiftUnion,
  swiftLiteralCase,
  swiftString,
  swiftType,
} from "../ai-client/swift";
import type { HttpApiModel } from "./model";
import { httpCalls, type HttpNamespace } from "./calls";

type Literal = string | number | boolean;
type LiteralType = { name: string; value: Literal };

// A singleton wire value becomes its own native type. Reserve the extractor's
// names first so nested fields and generated literal names cannot shadow them.
function nativeModels(api: HttpApiModel) {
  const names = new Set(api.types.map((type) => type.name));
  const literals: LiteralType[] = [];
  let usesJson = false;
  function fieldType(type: TypeRef, name: string): TypeRef {
    switch (type.kind) {
      case "array":
        return { ...type, item: fieldType(type.item, name + "Item") };
      case "map":
        return { ...type, value: fieldType(type.value, name + "Value") };
      case "nullable":
        return { ...type, inner: fieldType(type.inner, name) };
      case "named":
        return type;
      case "json":
        usesJson = true;
        return type;
      case "never":
        throw new Error(
          `${name}: HTTP object rendering does not support ${type.kind} fields yet`,
        );
      default: {
        if (type.literal === undefined) return type;
        let unique = name;
        for (let i = 2; names.has(unique); i++) unique = name + i;
        names.add(unique);
        literals.push({ name: unique, value: type.literal });
        return { kind: "named", name: unique };
      }
    }
  }
  const types = api.types.map((type): NamedType<boolean> => {
    if (type.kind !== "object") return type;
    const properties: Property[] = type.properties.map((p) => ({
      ...p,
      type: fieldType(p.type, type.name + pascalCase(p.key)),
    }));
    return { ...type, properties };
  });
  // A variant that extraction kept as raw JSON has no native class to implement
  // the union. Preserve the whole payload on both platforms in that case.
  const rawUnions = new Set(
    types
      .filter(
        (type) =>
          type.kind === "union" &&
          type.variants.some((v) => v.type.kind !== "named"),
      )
      .map((type) => type.name),
  );
  return {
    types,
    literals,
    rawUnions,
    usesJson: usesJson || rawUnions.size > 0,
  };
}

function swiftLiteral({ name, value }: LiteralType): string[] {
  const scalar =
    typeof value === "string"
      ? "String"
      : typeof value === "boolean"
        ? "Bool"
        : "Double";
  const wire = typeof value === "string" ? swiftString(value) : String(value);
  const literalCase = swiftLiteralCase(value);
  return [
    `public enum ${name}: Codable, Hashable, Sendable {`,
    `  case ${literalCase}`,
    "",
    "  public init(from decoder: Decoder) throws {",
    "    let container = try decoder.singleValueContainer()",
    `    guard try container.decode(${scalar}.self) == ${wire} else {`,
    `      throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unexpected ${name}")`,
    "    }",
    `    self = .${literalCase}`,
    "  }",
    "",
    "  public func encode(to encoder: Encoder) throws {",
    "    var container = encoder.singleValueContainer()",
    `    try container.encode(${wire} as ${scalar})`,
    "  }",
    "}",
  ];
}

function kotlinLiteral(
  { name, value }: LiteralType,
  packageName: string,
): string[] {
  const scalar =
    typeof value === "string"
      ? "String"
      : typeof value === "boolean"
        ? "Boolean"
        : "Double";
  let wire = typeof value === "string" ? kotlinString(value) : String(value);
  if (typeof value === "number" && !/[.e]/i.test(wire)) wire += ".0";
  return [
    `@Serializable(with = ${name}.Serializer::class)`,
    `public data object ${name} {`,
    `  public object Serializer : KSerializer<${name}> {`,
    `    override val descriptor = PrimitiveSerialDescriptor("${packageName}.${name}", PrimitiveKind.${scalar.toUpperCase()})`,
    `    override fun deserialize(decoder: Decoder): ${name} {`,
    `      if (decoder.decode${scalar}() != ${wire}) throw SerializationException("Unexpected ${name}")`,
    `      return ${name}`,
    "    }",
    `    override fun serialize(encoder: Encoder, value: ${name}) = encoder.encode${scalar}(${wire})`,
    "  }",
    "}",
  ];
}

/** `api.notes.list(...)`: a client type holding one nested struct per path segment. */
function swiftNamespace(node: HttpNamespace): string[] {
  const lines = [
    `public struct ${node.type}: Sendable {`,
    "  private let client: GemiHTTPClient",
    "",
    `  ${node.name ? "fileprivate" : "public"} init(client: GemiHTTPClient) {`,
    "    self.client = client",
    "  }",
  ];
  for (const child of node.children)
    lines.push(
      "",
      `  public var ${swiftEscape(child.name)}: ${child.type} { ${child.type}(client: client) }`,
    );
  for (const call of node.calls) {
    const parameters: string[] = [];
    const segments = call.segments.map(swiftString);
    const args = [`method: ${swiftString(call.method)}`];
    if (call.param) {
      parameters.push(`${swiftEscape(call.param)}: String`);
      segments.push(swiftEscape(call.param));
    }
    args.push(`segments: [${segments.join(", ")}]`);
    if (call.search) {
      parameters.push(
        `search: ${call.search.type}${call.search.optional ? " = .init()" : ""}`,
      );
      args.push("search: search");
    }
    if (call.body) {
      parameters.push(`_ body: ${call.body}`);
      args.push("body: body");
    }
    const output = swiftType(call.output);
    const types = [`response: ${output}.self`];
    if (call.error) types.push(`rejection: ${call.error}.self`);
    lines.push(
      "",
      `  public func ${call.name}(${parameters.join(", ")}) async throws -> ${output} {`,
      "    try await client.send(",
      `      ${args.join(", ")},`,
      `      ${types.join(", ")})`,
      "  }",
    );
  }
  for (const child of node.children)
    lines.push(
      "",
      ...swiftNamespace(child).map((line) => (line ? "  " + line : line)),
    );
  lines.push("}");
  return lines;
}

function kotlinNamespace(
  node: HttpNamespace,
  exceptions: Map<string, string>,
): string[] {
  const lines = [
    `public class ${node.type}${node.name ? " internal constructor" : ""}(private val client: GemiHttpClient) {`,
  ];
  for (const child of node.children)
    lines.push(
      `  public val ${kotlinEscape(child.name)}: ${child.type} = ${child.type}(client)`,
    );
  for (const call of node.calls) {
    const parameters: string[] = [];
    const segments = call.segments.map(kotlinString);
    const args: string[] = [];
    if (call.param) {
      parameters.push(`${kotlinEscape(call.param)}: String`);
      segments.push(kotlinEscape(call.param));
    }
    if (call.search) {
      const { type, optional } = call.search;
      parameters.push(`search: ${type}${optional ? ` = ${type}()` : ""}`);
      args.push(
        `search = client.json.encodeToJsonElement(serializer<${type}>(), search),`,
      );
    }
    if (call.body) {
      parameters.push(`body: ${call.body}`);
      args.push(
        `body = client.json.encodeToString(serializer<${call.body}>(), body),`,
      );
    }
    const output = kotlinType(call.output);
    args.push(`output = serializer<${output}>(),`);
    if (call.error)
      args.push(
        `rejection = serializer<${call.error}>(),`,
        `exception = ::${exceptions.get(call.error)},`,
      );
    if (lines.length > 1) lines.push("");
    lines.push(
      `  public suspend fun ${call.name}(${parameters.join(", ")}): ${output} =`,
      "    client.send(",
      `      method = ${kotlinString(call.method)}, segments = listOf(${segments.join(", ")}),`,
      ...args.map((line) => "      " + line),
      "    )",
    );
  }
  for (const child of node.children)
    lines.push(
      "",
      ...kotlinNamespace(child, exceptions).map((line) =>
        line ? "  " + line : line,
      ),
    );
  lines.push("}");
  return lines;
}

/** Models for the whole API, and with a client name, a client calling its routes. */
export function renderHttpSwift(
  api: HttpApiModel,
  clientName?: string,
): string {
  const { types, literals, usesJson, rawUnions } = nativeModels(api);
  const defaults = new Map(
    literals.map(({ name, value }) => [name, "." + swiftLiteralCase(value)]),
  );
  const declarations = types.map((type) => {
    switch (type.kind) {
      case "object":
        return renderStruct(type.name, type.properties, defaults);
      case "enum":
        return swiftEnum(type.name, type.values);
      case "union":
        return rawUnions.has(type.name)
          ? [`public typealias ${type.name} = JSONValue`]
          : swiftUnion(type.name, type.discriminant, type.variants);
    }
  });
  if (clientName) {
    const { root, errors } = httpCalls(api);
    for (const error of errors) {
      const names = caseIdentifiers(
        error.statuses.map(({ value }) => String(value)),
      );
      declarations.push([
        `extension ${error.name}: GemiHTTPRouteError {`,
        ...(error.statuses[0]!.value === undefined
          ? [`  public var httpStatus: Int { ${error.statuses[0]!.status} }`]
          : [
              "  public var httpStatus: Int {",
              "    switch self {",
              ...error.statuses.map(
                ({ status }, i) => `    case .${names[i]}: ${status}`,
              ),
              "    }",
              "  }",
            ]),
        "}",
      ]);
    }
    declarations.push(swiftNamespace({ ...root, type: clientName }));
  }
  return (
    [
      [
        `// Generated from ${api.source}. Do not edit.`,
        "import Foundation",
        ...(usesJson ? ["import GemiChat"] : []),
        ...(clientName ? ["import GemiHTTP"] : []),
      ],
      ...declarations,
      ...literals.map(swiftLiteral),
    ]
      .map((block) => block.join("\n"))
      .join("\n\n") + "\n"
  );
}

export function renderHttpKotlin(
  api: HttpApiModel,
  packageName: string,
  clientName?: string,
): string {
  const invalid = invalidPackage(packageName);
  if (invalid) throw new Error(invalid);
  const { types, literals, usesJson, rawUnions } = nativeModels(api);
  const defaults = new Set(literals.map((literal) => literal.name));
  const imports = new Set<string>();
  if (usesJson) imports.add("kotlinx.serialization.json.JsonElement");
  if (literals.length) {
    for (const name of [
      "KSerializer",
      "SerializationException",
      "descriptors.PrimitiveKind",
      "descriptors.PrimitiveSerialDescriptor",
      "encoding.Decoder",
      "encoding.Encoder",
    ]) {
      imports.add("kotlinx.serialization." + name);
    }
  }
  const parents = new Map<string, string>();
  for (const type of types) {
    if (type.kind === "union" && !rawUnions.has(type.name))
      for (const variant of type.variants)
        if (variant.type.kind === "named")
          parents.set(variant.type.name, type.name);
  }
  const declarations = types.map((type) => {
    if (rawUnions.has(type.name))
      return [`public typealias ${type.name} = JsonElement`];
    imports.add("kotlinx.serialization.Serializable");
    switch (type.kind) {
      case "object":
        return renderClass(
          type.name,
          type.properties,
          parents.get(type.name),
          defaults,
          imports,
        );
      case "enum":
        imports.add("kotlinx.serialization.SerialName");
        return kotlinEnum(type.name, type.values);
      case "union":
        for (const name of [
          "DeserializationStrategy",
          "SerializationException",
          "json.JsonContentPolymorphicSerializer",
          "json.JsonElement",
          "json.JsonPrimitive",
          "json.jsonObject",
        ])
          imports.add("kotlinx.serialization." + name);
        return kotlinUnion(type.name, type.discriminant, type.variants, true);
    }
  });
  if (clientName) {
    const { root, errors } = httpCalls(api);
    imports.add("dev.gemijs.http.GemiHttpClient");
    imports.add("kotlinx.serialization.serializer");
    if (errors.length) imports.add("dev.gemijs.http.GemiHttpException");
    const taken = new Set([...types, ...literals].map((type) => type.name));
    const exceptions = new Map<string, string>();
    for (const { name, statuses } of errors) {
      let exception = name + "Exception";
      for (let i = 2; taken.has(exception); i++)
        exception = name + "Exception" + i;
      exceptions.set(name, exception);
      const head = `public class ${exception}(public val error: ${name}) : GemiHttpException(`;
      declarations.push(
        statuses[0]!.value === undefined
          ? [`${head}${statuses[0]!.status})`]
          : [
              head,
              "  when (error) {",
              ...statuses.map(
                ({ type, status }) => `    is ${type} -> ${status}`,
              ),
              "  },",
              ")",
            ],
      );
    }
    declarations.push(
      kotlinNamespace({ ...root, type: clientName }, exceptions),
    );
  }
  return (
    [
      [
        `// Generated from ${api.source}. Do not edit.`,
        `package ${packageName}`,
      ],
      [...imports].sort().map((name) => "import " + name),
      ...declarations,
      ...literals.map((literal) => kotlinLiteral(literal, packageName)),
    ]
      .filter((block) => block.length)
      .map((block) => block.join("\n"))
      .join("\n\n") + "\n"
  );
}
