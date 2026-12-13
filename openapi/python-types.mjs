#!/usr/bin/env node
// Writes python/src/taoswap/_types.py: TypedDicts for the 200 JSON answers of the operations in manifest.json and for the component
// schemas they reach. `npm run generate` runs it. Its lines are already as `ruff format` writes them, which CI checks.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const WIDTH = 140; // line-length in python/pyproject.toml
const COMPONENT = "#/components/schemas/";
const KEYWORDS = new Set(
  `False None True and as assert async await break class continue def del elif else except finally for from global if import in is
  lambda nonlocal not or pass raise return try while with yield`.split(/\s+/),
);
// The names the module itself uses, which no type may take.
const TAKEN = new Set(["Any", "Literal", "TypeAlias", "TypedDict", "annotations", "bool", "dict", "float", "int", "list", "str"]);
const ANY = ["Any"];
const NONE = ["None"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isName = (text) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) && !KEYWORDS.has(text) && !text.startsWith("__");
const pascal = (text) =>
  text
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

// A type is the list of its union's members. A member is a name or a literal, or { head, args } for a subscript such as list[...].
const render = (type) =>
  type.map((member) => (typeof member === "string" ? member : `${member.head}[${member.args.map(render).join(", ")}]`)).join(" | ");

/** The union of `types`, each member once and None last; Any absorbs the rest. */
function union(...types) {
  const members = [];
  for (const member of types.flat()) {
    if (!members.some((known) => render([known]) === render([member]))) members.push(member);
  }
  if (members.includes("Any")) return ANY;
  return [...members.filter((member) => member !== "None"), ...members.filter((member) => member === "None")];
}

/** The type names `type` refers to. */
const refers = (type) =>
  type.flatMap((member) => (typeof member === "string" ? (isName(member) ? [member] : []) : member.args.flatMap(refers)));

/** The typing names `type` needs imported. */
const imports = (type) =>
  type.flatMap((member) => {
    if (typeof member === "string") return member === "Any" ? ["Any"] : [];
    return [...(member.head === "Literal" ? ["Literal"] : []), ...member.args.flatMap(imports)];
  });

/** `value` as a Python literal, or null for a value Literal cannot hold, such as a float. */
function pythonLiteral(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  return Number.isInteger(value) ? String(value) : null;
}

/**
 * The lines of `lead`, the type and `tail` at `indent`: one line when it fits, else split where ruff format splits it. A union too long
 * for one line goes in parentheses, one member per line when it overflows them too; within brackets (`nested`) it needs none.
 */
function layout(lead, type, tail, indent, nested = false) {
  const line = `${indent}${lead}${render(type)}${tail}`;
  if (line.length <= WIDTH) return [line];
  const inner = `${indent}    `;
  if (type.length > 1) {
    if (nested) {
      const lines = type.flatMap((member, index) => layout(index ? "| " : lead, [member], "", indent, true));
      lines[lines.length - 1] += tail;
      return lines;
    }
    const flat = `${inner}${render(type)}`;
    return [`${indent}${lead}(`, ...(flat.length <= WIDTH ? [flat] : layout("", type, "", inner, true)), `${indent})${tail}`];
  }
  const [member] = type;
  if (typeof member === "string") return [line];
  const flat = `${inner}${member.args.map(render).join(", ")}`;
  let body = [flat];
  if (flat.length > WIDTH) {
    // Several arguments that overflow go one per line with a trailing comma; a single one splits on its own.
    body =
      member.args.length === 1
        ? layout("", member.args[0], "", inner, true)
        : member.args.flatMap((arg) => layout("", arg, ",", inner, true));
  }
  return [`${indent}${lead}${member.head}[`, ...body, `${indent}]${tail}`];
}

/** ruff's RUF022 order: SCREAMING_CASE names, then CamelCase, then the rest, each in natural order. */
function sortNames(names) {
  const group = (name) => (name.length > 1 && name === name.toUpperCase() && name !== name.toLowerCase() ? 0 : /^[A-Z]/.test(name) ? 1 : 2);
  const chunks = (name) => name.match(/\d+|\D/g) ?? [];
  const natural = (a, b) => {
    const [left, right] = [chunks(a), chunks(b)];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const [x, y] = [left[index], right[index]];
      if (x === y) continue;
      if (/^\d/.test(x) && /^\d/.test(y)) return Number(x) - Number(y) || x.length - y.length;
      return x < y ? -1 : 1;
    }
    return left.length - right.length;
  };
  return [...names].sort((a, b) => group(a) - group(b) || natural(a, b));
}

/**
 * The source of python/src/taoswap/_types.py: a type for each component schema the 200 JSON answers of `manifest`'s operations reach.
 * An operation missing from `schema` is skipped, for check-manifest to report.
 */
export function pythonTypes(schema, manifest) {
  const components = schema.components?.schemas ?? {};
  const definitions = new Map();
  const nullOnly = (node) => Array.isArray(node?.enum) && node.enum.every((value) => value === null);
  const hasFields = (node) => isObject(node.properties) && Object.keys(node.properties).length > 0;

  function define(name, node) {
    if (definitions.has(name)) return;
    if (!isName(name) || TAKEN.has(name)) throw new Error(`the schema ${JSON.stringify(name)} cannot name a Python type`);
    definitions.set(name, null); // taken while its fields are read, since they may lead back to it
    definitions.set(name, hasFields(node) ? typedDict(name, node) : alias(name, typeOf(node, name)));
  }

  function reference(ref) {
    const name = ref.startsWith(COMPONENT) ? ref.slice(COMPONENT.length) : undefined;
    if (!name || !isObject(components[name])) throw new Error(`${ref} names no component schema`);
    if (nullOnly(components[name])) return NONE;
    define(name, components[name]);
    return [name];
  }

  function typeOf(node, hint) {
    if (!isObject(node)) return ANY;
    let type;
    if (typeof node.$ref === "string") type = reference(node.$ref);
    else if (Array.isArray(node.enum)) type = literal(node);
    else if (Array.isArray(node.allOf)) type = node.allOf.length === 1 ? typeOf(node.allOf[0], hint) : ANY;
    else if (Array.isArray(node.oneOf ?? node.anyOf))
      type = union(...(node.oneOf ?? node.anyOf).map((option, index) => typeOf(option, `${hint}${index + 1}`)));
    else type = typeOfType(node, hint);
    return node.nullable === true ? union(type, NONE) : type;
  }

  function literal(node) {
    const values = node.enum.filter((value) => value !== null);
    const nullable = values.length < node.enum.length ? NONE : [];
    const texts = values.map(pythonLiteral);
    if (texts.length === 0) return NONE;
    // An enum Literal cannot spell, such as one of floats, keeps its plain type.
    return union(texts.includes(null) ? typeOfType(node, "") : [{ head: "Literal", args: texts.map((text) => [text]) }], nullable);
  }

  function typeOfType(node, hint) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    return union(
      ...types.map((type) => {
        if (type === "string") return ["str"];
        if (type === "integer") return ["int"];
        if (type === "number") return ["float"];
        if (type === "boolean") return ["bool"];
        if (type === "null") return NONE;
        if (type === "array") return [{ head: "list", args: [typeOf(node.items, `${hint}Item`)] }];
        if (type === "object" || (type === undefined && isObject(node.properties))) return objectType(node, hint);
        return ANY;
      }),
    );
  }

  function objectType(node, hint) {
    if (hasFields(node)) {
      if (definitions.has(hint) || hint in components) throw new Error(`an inline object would take the name ${hint}, already a type`);
      define(hint, node);
      return [hint];
    }
    const values = node.additionalProperties;
    return [{ head: "dict", args: [["str"], isObject(values) ? typeOf(values, `${hint}Value`) : ANY] }];
  }

  function alias(name, type) {
    return { lines: layout(`${name}: TypeAlias = `, type, "", ""), needs: refers(type), imports: ["TypeAlias", ...imports(type)] };
  }

  // A key that is no Python name, such as "24h", needs the functional syntax.
  const plain = (fields) => fields.every(([key]) => isName(key));

  function part(name, bases, fields, total) {
    const options = total ? [] : ["total=False"];
    const types = fields.map(([, type]) => type);
    const used = ["TypedDict", ...types.flatMap(imports)];
    if (plain(fields)) {
      const body = fields.length ? fields.flatMap(([key, type]) => layout(`${key}: `, type, "", "    ")) : ["    pass"];
      return { lines: [`class ${name}(${[...bases, ...options].join(", ")}):`, ...body], needs: [], imports: used };
    }
    const items = fields.flatMap(([key, type]) => layout(`${JSON.stringify(key)}: `, type, ",", "        "));
    const lines = [
      `${name} = TypedDict(`,
      `    ${JSON.stringify(name)},`,
      "    {",
      ...items,
      "    },",
      ...options.map((option) => `    ${option},`),
      ")",
    ];
    // The functional syntax evaluates its types at import: the types it names must come first.
    return { lines, needs: types.flatMap(refers), imports: used };
  }

  // Python 3.10 has no NotRequired: the required keys go in a total base, the others in a total=False subclass.
  function typedDict(name, node) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const fields = Object.entries(node.properties).map(([key, value]) => [key, typeOf(value, `${name}${pascal(key)}`)]);
    const mandatory = fields.filter(([key]) => required.has(key));
    const optional = fields.filter(([key]) => !required.has(key));
    let parts;
    if (mandatory.length === 0 || optional.length === 0) parts = [part(name, ["TypedDict"], fields, optional.length === 0)];
    else if (plain(optional))
      parts = [part(`_${name}Required`, ["TypedDict"], mandatory, true), part(name, [`_${name}Required`], optional, false)];
    else {
      parts = [
        part(`_${name}Required`, ["TypedDict"], mandatory, true),
        part(`_${name}Optional`, ["TypedDict"], optional, false),
        part(name, [`_${name}Required`, `_${name}Optional`], [], true),
      ];
    }
    return {
      lines: parts.flatMap((each, index) => [...(index ? ["", ""] : []), ...each.lines]),
      needs: parts.flatMap((each) => each.needs),
      imports: parts.flatMap((each) => each.imports),
    };
  }

  for (const path of Object.keys(manifest.operations ?? {})) {
    const answer = schema.paths?.[path]?.get?.responses?.["200"]?.content?.["application/json"]?.schema;
    if (answer) typeOf(answer, `${pascal(path)}Answer`);
  }

  const names = sortNames([...definitions.keys()]);
  const placed = [];
  const place = (name, path) => {
    if (placed.includes(name)) return;
    if (path.includes(name)) throw new Error(`${[...path, name].join(" > ")}: an alias or a functional TypedDict cannot refer to itself`);
    for (const need of definitions.get(name).needs) if (definitions.has(need)) place(need, [...path, name]);
    placed.push(name);
  };
  for (const name of names) place(name, []);
  const typing = new Set(placed.flatMap((name) => definitions.get(name).imports));

  return [
    '"""TypedDicts of the 200 JSON answers of the operations in openapi/manifest.json, and of the component schemas they reach.',
    "",
    "Generated from openapi/taoswap-api.json by openapi/python-types.mjs: do not edit. Run `npm run generate` at the repository root.",
    '"""',
    "",
    "from __future__ import annotations",
    "",
    `from typing import ${[...typing].sort().join(", ")}`,
    "",
    "__all__ = [",
    ...names.map((name) => `    ${JSON.stringify(name)},`),
    "]",
    "",
    "",
    placed.map((name) => definitions.get(name).lines.join("\n")).join("\n\n\n"),
    "",
  ].join("\n");
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
  writeFileSync(
    new URL("../python/src/taoswap/_types.py", import.meta.url),
    pythonTypes(read("./taoswap-api.json"), read("./manifest.json")),
  );
  console.log("Wrote python/src/taoswap/_types.py");
}
