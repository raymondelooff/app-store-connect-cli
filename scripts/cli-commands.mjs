// Builds the CLI's command table from Forge's own model of the specification,
// so each command calls the client method of the same name.
//
// Path parameters are positionals and query parameters are flags. Request
// bodies are JSON:API documents, which would be tedious to type, so:
//
//   data.attributes.<name>            --<name> <value>
//   data.relationships.<name>.data    --<name> <id>, repeatable for a list
//   data, when it is only a reference --id <id>, repeatable for a list
//
// The CLI fills in every resource type, and the id of the updated resource.
import { parse } from "@cloudflare/forge";

const RESERVED = ["all", "dry-run", "help", "json"];

function unwrap(type) {
  if (type.kind === "model") return unwrap(type.model.type);
  if (type.kind === "union") {
    const members = type.members.filter((member) => member.scalar !== "null");
    if (members.length === 1) return unwrap(members[0]);
  }
  return type;
}

// A union inside an intersection only says which of the fields go together.
function fieldsOf(type) {
  const plain = unwrap(type);
  if (plain.kind === "object") return plain.fields;
  if (plain.kind === "intersection") {
    const objects = plain.members.filter((member) => unwrap(member).kind !== "union");
    return objects.flatMap(fieldsOf);
  }
  throw new Error(`expected an object, got ${plain.kind}`);
}

const fieldNamed = (fields, name) => fields.find((field) => field.wireName === name);

function valueType(type) {
  const plain = unwrap(type);
  if (plain.kind === "enum") return { type: "string", enum: [...plain.values] };
  if (plain.kind === "scalar") {
    if (plain.scalar === "number" || plain.scalar === "boolean") return { type: plain.scalar };
    if (plain.scalar === "unknown") return { type: "json" };
    return { type: "string" };
  }
  if (plain.kind === "array") {
    const item = valueType(plain.elem);
    return item.type === "json" ? item : { ...item, list: true };
  }
  return { type: "json" };
}

// A reference to other resources: `{ type, id }`, or a list of them.
function referenceType(type) {
  const plain = unwrap(type);
  const list = plain.kind === "array";
  const fields = fieldsOf(list ? plain.elem : plain);
  return { type: "string", ...(list ? { list: true } : {}), resource: resourceType(fields) };
}

function resourceType(fields) {
  const { values } = unwrap(fieldNamed(fields, "type").type);
  if (values.length !== 1) throw new Error(`expected one resource type, got ${values.join(", ")}`);
  return values[0];
}

function bodyFlags(body) {
  const fields = fieldsOf(body.json.type);
  const data = fieldNamed(fields, "data");
  const plain = unwrap(data.type);
  const members = fieldsOf(plain.kind === "array" ? plain.elem : plain);
  const attributes = fieldNamed(members, "attributes");
  const relationships = fieldNamed(members, "relationships");
  const flags = [];

  if (!attributes && !relationships && fieldNamed(members, "id")) {
    flags.push({ field: fieldNamed(members, "id"), path: ["data"], required: true, ...referenceType(data.type) });
    return { flags };
  }
  for (const field of attributes ? fieldsOf(attributes.type) : []) {
    flags.push({ field, path: ["data", "attributes", field.wireName], required: attributes.required && field.required, ...valueType(field.type) });
  }
  for (const field of relationships ? fieldsOf(relationships.type) : []) {
    const reference = referenceType(fieldNamed(fieldsOf(field.type), "data").type);
    flags.push({ field, path: ["data", "relationships", field.wireName, "data"], required: relationships.required && field.required, ...reference });
  }
  const included = fieldNamed(fields, "included");
  if (included) flags.push({ field: included, path: ["included"], required: false, type: "json" });
  return { flags, resource: { type: resourceType(members), ...(fieldNamed(members, "id") ? { id: true } : {}) } };
}

function command(group, method) {
  const id = `${group.name.kebab()} ${method.name.kebab()}`;
  const parameters = method.request ? fieldsOf(method.request).filter((field) => method.location(field)) : [];
  const query = parameters
    .filter((field) => method.location(field).in === "query")
    .map((field) => ({ field, query: field.name.camel(), required: field.required, ...valueType(field.type) }));
  const body = method.body ? bodyFlags(method.body) : { flags: [] };

  const flags = {};
  for (const { field, required, ...flag } of [...query, ...body.flags]) {
    const name = field.name.kebab();
    if (flags[name] || RESERVED.includes(name)) throw new Error(`${id}: --${name} is taken`);
    if (flag.path && field.name.camel() !== field.wireName) throw new Error(`${id}: ${field.wireName} is ${field.name.camel()} in the client`);
    flags[name] = { ...flag, ...(required ? { required } : {}) };
  }

  const accept = method.extension("x-accept");
  return {
    call: [group.name.camel(), method.name.camel()],
    http: `${method.httpMethod} ${method.path}`,
    args: [...method.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name),
    flags,
    ...(accept ? { accept } : {}),
    ...(method.body ? { body: body.resource ?? {} } : {}),
    ...(method.deprecated ? { deprecated: true } : {}),
  };
}

export function commandTable(spec) {
  const table = {};
  for (const group of parse(JSON.stringify(spec)).groups) {
    const commands = {};
    for (const method of group.methods) commands[method.name.kebab()] = command(group, method);
    table[group.name.kebab()] = commands;
  }
  return table;
}
