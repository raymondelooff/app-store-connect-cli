// Loads Apple's specification and prepares it, in memory, for Forge:
//
//   - Every operation gets a group and method name from its operationId:
//       apps_getCollection                       apps list
//       apps_builds_getToManyRelated             apps list-builds
//       betaGroups_betaTesters_createToManyRelationship
//                                                beta-groups add-beta-testers
//   - Forge skips query parameters whose name is not an identifier, so
//     `filter[app.name]` becomes `filter_app__name`. src/client.ts turns it
//     back when it sends the request.
//   - Forge skips operations that do not answer with JSON, so reports and CSV
//     files are declared as a JSON string. src/client.ts makes them one. Their
//     own media type is kept in `x-accept` for the CLI's Accept header.
//   - Date formats are dropped, so dates stay ISO 8601 strings.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const fromRoot = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

export const config = JSON.parse(readFileSync(fromRoot("forge.config.json"), "utf8"));

const HTTP_METHODS = ["get", "post", "patch", "delete", "put"];

const INSTANCE_METHODS = {
  getCollection: "list",
  getInstance: "get",
  createInstance: "create",
  updateInstance: "update",
  deleteInstance: "delete",
};

const RELATED_METHODS = {
  getToManyRelated: (name) => `list${name}`,
  getToOneRelated: (name) => `get${name}`,
  getToManyRelationship: (name) => `list${name}Linkages`,
  getToOneRelationship: (name) => `get${name}Linkage`,
  createToManyRelationship: (name) => `add${name}`,
  replaceToManyRelationship: (name) => `replace${name}`,
  deleteToManyRelationship: (name) => `remove${name}`,
  updateToOneRelationship: (name) => `set${name}`,
  getMetrics: (name) => `get${name}Metrics`,
};

/** The group and method name of an operationId. */
export function commandName(operationId) {
  const parts = operationId.split("_");
  const group = parts[0];
  if (parts.length === 2 && INSTANCE_METHODS[parts[1]]) {
    return { group, method: INSTANCE_METHODS[parts[1]] };
  }
  if (parts.length === 3 && RELATED_METHODS[parts[2]]) {
    const related = parts[1].charAt(0).toUpperCase() + parts[1].slice(1);
    return { group, method: RELATED_METHODS[parts[2]](related) };
  }
  throw new Error(`no naming rule for operationId ${operationId}`);
}

function renameParameter(parameter) {
  const match = parameter.name.match(/^(\w+)\[(.+)\]$/);
  if (match) parameter.name = `${match[1]}_${match[2].replaceAll(".", "__")}`;
}

function declareAsJson(operation) {
  for (const [status, response] of Object.entries(operation.responses)) {
    const types = Object.keys(response.content ?? {});
    if (!status.startsWith("2") || types.length === 0 || types.includes("application/json")) continue;
    operation["x-accept"] = types[0];
    const schema = types[0].endsWith("+json") ? response.content[types[0]].schema : { type: "string" };
    response.content = { "application/json": { schema } };
  }
}

function dropDateFormats(node) {
  if (!node || typeof node !== "object") return;
  if (node.format === "date-time" || node.format === "date") delete node.format;
  Object.values(node).forEach(dropDateFormats);
}

export function loadOpenApi() {
  const spec = JSON.parse(readFileSync(fromRoot(config.spec), "utf8"));
  const seen = new Set();
  for (const item of Object.values(spec.paths)) {
    item.parameters?.forEach(renameParameter);
    for (const httpMethod of HTTP_METHODS) {
      const operation = item[httpMethod];
      if (!operation) continue;
      const { group, method } = commandName(operation.operationId);
      if (seen.has(`${group}.${method}`)) throw new Error(`two operations are named ${group}.${method}`);
      seen.add(`${group}.${method}`);
      operation["x-forge-group-name"] = group;
      operation["x-forge-method-name"] = method;
      operation.parameters?.forEach(renameParameter);
      declareAsJson(operation);
    }
  }
  dropDateFormats(spec);
  return spec;
}
