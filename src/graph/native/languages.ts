/**
 * What to read from each language's syntax tree (tree-sitter node types). A generic walker (extract.ts) uses these:
 *   defs     node type -> kind ("class", "function", ...), or a function deciding it (null = not a definition)
 *   calls    node types that are calls; the callee's last name is taken (foo, x.foo, X::foo, this.foo -> foo)
 *   imports  node type -> module names it imports
 *   importCalls  calls that are really imports (require('x'), require_relative 'x')
 *   containers   nodes that are not definitions but name the type their methods belong to (Rust impl)
 *   pkg      node type -> the file's package / namespace (for fully qualified imports: Java, Kotlin, C#, ...)
 * Grammar node names are from the tree-sitter grammars shipped in tree-sitter-wasms.
 */
export type N = any; // web-tree-sitter Node
export type KindOf = string | ((n: N) => string | null);

export interface LangSpec {
  id: string;            // grammar file: tree-sitter-<id>.wasm
  exts: string[];
  defs: Record<string, KindOf>;
  calls: string[];
  callee?: (n: N) => N | string | null;
  imports: Record<string, (n: N) => string[]>;
  importCalls?: string[];
  containers?: Record<string, (n: N) => string | null>;
  pkg?: Record<string, (n: N) => string | null>;
  name?: (n: N) => string | null;
  bodySibling?: boolean;  // Dart: a function's body is the next sibling of its signature
}

const str = (n: N | null | undefined): string | null => {
  if (!n) return null;
  const t = String(n.text ?? "");
  const m = /^[rbuf]*(['"`])([\s\S]*)\1$/i.exec(t.trim());
  return (m ? m[2] : t).trim() || null;
};
const field = (n: N, f: string) => n?.childForFieldName?.(f) ?? null;
const kids = (n: N): N[] => n?.namedChildren ?? [];
const firstOf = (n: N, types: string[]): N | null => kids(n).find((c) => types.includes(c.type)) ?? null;
const findDeep = (n: N, types: string[]): N | null => {
  if (!n) return null;
  if (types.includes(n.type)) return n;
  for (const c of kids(n)) { const r = findDeep(c, types); if (r) return r; }
  return null;
};
const isFn = (v: N) => !!v && /^(arrow_function|function_expression|function|generator_function)$/.test(v.type);
const strArg = (n: N): string | null => {
  const args = field(n, "arguments") ?? firstOf(n, ["arguments", "argument_list", "call_suffix", "value_arguments"]);
  const s = findDeep(args, ["string", "string_literal", "interpreted_string_literal", "raw_string_literal", "string_fragment"]);
  return s ? str(s.type === "string_fragment" ? s : s) : null;
};

const JS_DEFS: Record<string, KindOf> = {
  function_declaration: "function", generator_function_declaration: "function", class_declaration: "class", abstract_class_declaration: "class",
  class: "class", method_definition: "method", interface_declaration: "interface", type_alias_declaration: "type", enum_declaration: "enum",
  variable_declarator: (n) => (isFn(field(n, "value")) ? "function" : null),
  public_field_definition: (n) => (isFn(field(n, "value")) ? "method" : null),
  field_definition: (n) => (isFn(field(n, "value")) ? "method" : null),
};
const JS: Omit<LangSpec, "id" | "exts"> = {
  defs: JS_DEFS,
  calls: ["call_expression", "new_expression", "jsx_self_closing_element", "jsx_opening_element"],
  callee: (n) => (n.type === "new_expression" ? field(n, "constructor") : n.type.startsWith("jsx_") ? (/^[A-Z]/.test(field(n, "name")?.text ?? "") ? field(n, "name") : null) : field(n, "function")),
  imports: {
    import_statement: (n) => [str(field(n, "source"))].filter(Boolean) as string[],
    export_statement: (n) => [str(field(n, "source"))].filter(Boolean) as string[],
  },
  importCalls: ["require", "import"],
};

export const LANGS: LangSpec[] = [
  { id: "typescript", exts: [".ts", ".mts", ".cts"], ...JS },
  { id: "tsx", exts: [".tsx"], ...JS },
  { id: "javascript", exts: [".js", ".mjs", ".cjs", ".jsx"], ...JS },
  {
    id: "python", exts: [".py", ".pyi"],
    defs: { function_definition: "function", class_definition: "class" },
    calls: ["call"],
    imports: {
      import_statement: (n) => kids(n).map((c) => (c.type === "aliased_import" ? field(c, "name")?.text : c.type === "dotted_name" ? c.text : null)).filter(Boolean),
      import_from_statement: (n) => {
        const mod = field(n, "module_name")?.text ?? "";
        if (/^\.+$/.test(mod)) return kids(n).filter((c) => c !== field(n, "module_name") && (c.type === "dotted_name" || c.type === "aliased_import")).map((c) => mod + (c.type === "aliased_import" ? field(c, "name")?.text : c.text));
        return mod ? [mod] : [];
      },
    },
  },
  {
    id: "go", exts: [".go"],
    defs: {
      function_declaration: "function", method_declaration: "method", method_spec: "method", method_elem: "method", // interface methods too
      type_spec: (n) => { const t = field(n, "type")?.type; return t === "struct_type" ? "struct" : t === "interface_type" ? "interface" : "type"; },
    },
    calls: ["call_expression"],
    imports: { import_spec: (n) => [str(field(n, "path"))].filter(Boolean) as string[] },
    containers: { method_declaration: (n) => findDeep(field(n, "receiver"), ["type_identifier"])?.text ?? null },
    pkg: { package_clause: (n) => kids(n)[0]?.text ?? null },
  },
  {
    id: "java", exts: [".java"],
    defs: { class_declaration: "class", interface_declaration: "interface", enum_declaration: "enum", record_declaration: "class", annotation_type_declaration: "interface",
      method_declaration: "method", constructor_declaration: "method" },
    calls: ["method_invocation", "object_creation_expression"],
    callee: (n) => (n.type === "object_creation_expression" ? field(n, "type") : field(n, "name")),
    imports: { import_declaration: (n) => [kids(n).filter((c) => c.type !== "asterisk").map((c) => c.text).join(".") + (kids(n).some((c) => c.type === "asterisk") ? ".*" : "")] },
    pkg: { package_declaration: (n) => kids(n).find((c) => c.type !== "annotation")?.text ?? null },
  },
  {
    id: "kotlin", exts: [".kt", ".kts"],
    defs: { class_declaration: "class", object_declaration: "class", function_declaration: "function" },
    calls: ["call_expression"],
    callee: (n) => kids(n)[0],
    imports: { import_header: (n) => [kids(n).find((c) => c.type === "identifier")?.text ?? ""].filter(Boolean) },
    pkg: { package_header: (n) => kids(n).find((c) => c.type === "identifier")?.text ?? null },
  },
  {
    id: "scala", exts: [".scala", ".sc"],
    defs: { class_definition: "class", object_definition: "class", trait_definition: "interface", function_definition: "function" },
    calls: ["call_expression", "instance_expression"],
    imports: { import_declaration: (n) => [field(n, "path")?.text ?? kids(n)[0]?.text].filter(Boolean) },
    pkg: { package_clause: (n) => field(n, "name")?.text ?? kids(n)[0]?.text ?? null },
  },
  {
    id: "c_sharp", exts: [".cs"],
    defs: { class_declaration: "class", interface_declaration: "interface", struct_declaration: "struct", enum_declaration: "enum", record_declaration: "class",
      method_declaration: "method", constructor_declaration: "method" },
    calls: ["invocation_expression", "object_creation_expression"],
    callee: (n) => (n.type === "object_creation_expression" ? field(n, "type") : field(n, "function")),
    imports: { using_directive: (n) => [kids(n).find((c) => /qualified_name|identifier/.test(c.type))?.text ?? ""].filter(Boolean) },
    pkg: { namespace_declaration: (n) => field(n, "name")?.text ?? null, file_scoped_namespace_declaration: (n) => field(n, "name")?.text ?? null },
  },
  {
    id: "rust", exts: [".rs"],
    defs: { function_item: "function", function_signature_item: "function", struct_item: "struct", enum_item: "enum", trait_item: "interface", union_item: "struct",
      mod_item: (n) => (field(n, "body") ? "module" : null) },
    calls: ["call_expression", "macro_invocation"],
    callee: (n) => (n.type === "macro_invocation" ? null : field(n, "function")),
    imports: {
      use_declaration: (n) => [field(n, "argument")?.text?.replace(/::\{[\s\S]*\}$/, "").replace(/\s+as\s+\w+$/, "") ?? ""].filter(Boolean),
      mod_item: (n) => (field(n, "body") ? [] : [`mod:${field(n, "name")?.text}`]),
    },
    containers: { impl_item: (n) => findDeep(field(n, "type"), ["type_identifier"])?.text ?? null },
  },
  {
    id: "ruby", exts: [".rb", ".rake"],
    defs: { class: "class", module: "module", method: "method", singleton_method: "method" },
    calls: ["call"],
    callee: (n) => field(n, "method"),
    imports: {},
    importCalls: ["require", "require_relative", "load", "autoload"],
  },
  {
    id: "php", exts: [".php"],
    defs: { class_declaration: "class", interface_declaration: "interface", trait_declaration: "class", enum_declaration: "enum", function_definition: "function", method_declaration: "method" },
    calls: ["function_call_expression", "member_call_expression", "scoped_call_expression", "nullsafe_member_call_expression", "object_creation_expression"],
    callee: (n) => (n.type === "function_call_expression" ? field(n, "function") : n.type === "object_creation_expression" ? firstOf(n, ["name", "qualified_name"]) : field(n, "name")),
    imports: {
      namespace_use_clause: (n) => [n.text.replace(/\s+as\s+\w+$/i, "")],
      require_expression: (n) => [str(findDeep(n, ["string", "encapsed_string"]))].filter(Boolean) as string[],
      require_once_expression: (n) => [str(findDeep(n, ["string", "encapsed_string"]))].filter(Boolean) as string[],
      include_expression: (n) => [str(findDeep(n, ["string", "encapsed_string"]))].filter(Boolean) as string[],
      include_once_expression: (n) => [str(findDeep(n, ["string", "encapsed_string"]))].filter(Boolean) as string[],
    },
    pkg: { namespace_definition: (n) => field(n, "name")?.text ?? null },
  },
  {
    id: "swift", exts: [".swift"],
    defs: { class_declaration: (n) => (/^\s*(struct)\b/.test(n.text) ? "struct" : /^\s*enum\b/.test(n.text) ? "enum" : "class"), protocol_declaration: "interface", function_declaration: "function" },
    calls: ["call_expression"],
    callee: (n) => kids(n)[0],
    imports: { import_declaration: (n) => [kids(n)[0]?.text ?? ""].filter(Boolean) },
  },
  {
    id: "dart", exts: [".dart"],
    defs: { class_definition: "class", mixin_declaration: "class", enum_declaration: "enum", extension_declaration: "class",
      method_signature: "method", function_signature: (n) => (n.parent?.type === "method_signature" ? null : "function") },
    name: (n) => (n.type === "method_signature" ? field(findDeep(n, ["function_signature", "getter_signature", "setter_signature", "constructor_signature"]), "name")?.text ?? null : null),
    calls: ["selector"],
    callee: (n) => {
      if (!kids(n).some((c) => c.type === "argument_part")) return null;
      const prev = n.previousNamedSibling;
      if (!prev) return null;
      if (prev.type === "identifier") return prev;
      return findDeep(prev, ["identifier"]);
    },
    imports: { import_specification: (n) => [str(findDeep(n, ["string_literal"]))].filter(Boolean) as string[] },
    bodySibling: true,
  },
  {
    id: "c", exts: [".c", ".h"],
    defs: { function_definition: "function", struct_specifier: (n) => (field(n, "body") ? "struct" : null), enum_specifier: (n) => (field(n, "body") ? "enum" : null) },
    name: (n) => cName(n),
    calls: ["call_expression"],
    imports: { preproc_include: (n) => (field(n, "path")?.type === "system_lib_string" ? [] : [str(field(n, "path"))].filter(Boolean) as string[]) },
  },
  {
    id: "cpp", exts: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
    defs: { function_definition: "function", class_specifier: (n) => (field(n, "body") ? "class" : null), struct_specifier: (n) => (field(n, "body") ? "struct" : null),
      enum_specifier: (n) => (field(n, "body") ? "enum" : null) },
    name: (n) => cName(n),
    calls: ["call_expression", "new_expression"],
    callee: (n) => (n.type === "new_expression" ? field(n, "type") : field(n, "function")),
    imports: { preproc_include: (n) => (field(n, "path")?.type === "system_lib_string" ? [] : [str(field(n, "path"))].filter(Boolean) as string[]) },
    pkg: {},
  },
  {
    id: "lua", exts: [".lua"],
    defs: { function_definition_statement: "function", local_function_definition_statement: "function", function_declaration: "function" },
    calls: ["call", "function_call"],
    callee: (n) => field(n, "function") ?? field(n, "name") ?? kids(n)[0],
    imports: {},
    importCalls: ["require"],
  },
  {
    id: "bash", exts: [".sh", ".bash"],
    defs: { function_definition: "function" },
    calls: ["command"],
    callee: (n) => { const c = field(n, "name")?.text; return c === "source" || c === "." ? null : field(n, "name"); },
    imports: { command: (n) => { const c = field(n, "name")?.text; return c === "source" || c === "." ? [str(field(n, "argument") ?? kids(n)[1]) ?? ""].filter(Boolean) : []; } },
  },
  {
    id: "elixir", exts: [".ex", ".exs"],
    defs: {
      call: (n) => { const t = field(n, "target")?.text; return t === "defmodule" ? "module" : t === "def" || t === "defp" || t === "defmacro" ? "function" : null; },
    },
    name: (n) => { const a = firstOf(n, ["arguments"]); const x = kids(a)[0]; return x ? (x.type === "call" ? field(x, "target")?.text : x.text)?.split(/[\s(,]/)[0] ?? null : null; },
    calls: ["call"],
    callee: (n) => { const t = field(n, "target"); return t && !/^(def|defp|defmodule|defmacro|alias|import|use|require)$/.test(t.text) ? t : null; },
    imports: { call: (n) => { const t = field(n, "target")?.text; return t && /^(alias|import|use|require)$/.test(t) ? [kids(firstOf(n, ["arguments"]))[0]?.text ?? ""].filter(Boolean) : []; } },
  },
  {
    id: "objc", exts: [".m", ".mm"],
    defs: { class_interface: "class", class_implementation: "class", protocol_declaration: "interface", category_interface: "class",
      method_definition: "method", method_declaration: (n) => (n.parent?.type === "class_interface" ? null : "method"), function_definition: "function" },
    name: (n) => (n.type === "function_definition" ? cName(n) : n.type.startsWith("method_") ? kids(n).find((c: N) => c.type === "identifier")?.text ?? null : null),
    calls: ["message_expression", "call_expression"],
    callee: (n) => (n.type === "message_expression" ? field(n, "method") : field(n, "function")),
    imports: { preproc_include: (n) => (field(n, "path")?.type === "system_lib_string" ? [] : [str(field(n, "path"))].filter(Boolean) as string[]),
      module_import: (n) => [kids(n).find((c: N) => /identifier|module/.test(c.type))?.text ?? ""].filter(Boolean) },
  },
  {
    id: "ocaml", exts: [".ml", ".mli"],
    defs: { let_binding: (n) => (kids(n).some((c: N) => c.type === "parameter") || /fun/.test(field(n, "body")?.type ?? "") ? "function" : null),
      module_binding: "module", type_binding: "type", class_binding: "class" },
    name: (n) => (n.type === "let_binding" ? field(n, "pattern")?.text ?? null : null),
    calls: ["application_expression"],
    imports: { open_module: (n) => [kids(n)[0]?.text ?? ""].filter(Boolean) },
  },
  {
    id: "rescript", exts: [".res", ".resi"],
    defs: { let_binding: (n) => (field(n, "body")?.type === "function" ? "function" : null), module_binding: "module", type_binding: "type" },
    name: (n) => (n.type === "let_binding" ? field(n, "pattern")?.text ?? null : null),
    calls: ["call_expression"],
    imports: { open_statement: (n) => [kids(n)[0]?.text ?? ""].filter(Boolean) },
  },
  {
    id: "solidity", exts: [".sol"],
    defs: { contract_declaration: "class", interface_declaration: "interface", library_declaration: "module", struct_declaration: "struct", enum_declaration: "enum",
      function_definition: "function", modifier_definition: "function", constructor_definition: (n) => (n ? "method" : null) },
    name: (n) => (n.type === "constructor_definition" ? "constructor" : null),
    calls: ["call_expression"],
    imports: { import_directive: (n) => [str(field(n, "source") ?? findDeep(n, ["string"]))].filter(Boolean) as string[] },
  },
  {
    id: "zig", exts: [".zig"],
    defs: { function_declaration: "function", variable_declaration: (n) => (kids(n).some((c: N) => /^(struct|enum|union|opaque)_declaration$/.test(c.type)) ? "struct" : null) },
    calls: ["call_expression"],
    imports: { builtin_function: (n) => (kids(n)[0]?.text === "@import" ? [str(findDeep(n, ["string_content", "string"])) ?? ""].filter(Boolean) : []) },
  },
  {
    id: "elisp", exts: [".el"],
    defs: { function_definition: "function", macro_definition: "function" },
    calls: ["list"],
    callee: (n) => { const h = kids(n)[0]; return h?.type === "symbol" && !/^(require|let\*?|if|when|unless|cond|progn|setq|lambda|quote|and|or|not)$/.test(h.text) ? h : null; },
    imports: { list: (n) => (kids(n)[0]?.text === "require" ? [kids(n)[1]?.text?.replace(/^'/, "") ?? ""].filter(Boolean) : []) },
  },
];

/** C / C++: the name is inside the declarator (int *foo(int), A::m(), operator==). */
function cName(n: N): string | null {
  const nm = field(n, "name");
  if (nm) return nm.text;
  let d = field(n, "declarator");
  for (let i = 0; d && i < 8; i++) {
    if (/^(identifier|field_identifier|type_identifier|destructor_name|operator_name)$/.test(d.type)) return d.text;
    if (d.type === "qualified_identifier") return field(d, "name")?.text ?? d.text.split("::").pop();
    d = field(d, "declarator") ?? kids(d)[0];
  }
  return null;
}

export const LANG_BY_EXT = new Map<string, LangSpec>(LANGS.flatMap((l) => l.exts.map((e) => [e, l] as [string, LangSpec])));
export { strArg, field, kids, findDeep };
