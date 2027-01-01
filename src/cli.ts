// The command line around the generated client: finds the command in the
// generated table, turns flags into a request and prints the response.
import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { ApiError } from "./api/index.js";
import { CREDENTIALS, CredentialsError, createToken, type Env } from "./auth.js";
import { type Command, type Flag, table } from "./cli/table.js";
import { createClient } from "./client.js";
import {
    askCredentials,
    deleteCredentials,
    loadCredentials,
    type Prompt,
    saveCredentials,
    type Stores,
    usesEnvironment,
} from "./credentials.js";
import { upload } from "./upload.js";

export interface CliIo extends Stores {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    stdin: () => string;
    prompt: Prompt;
    fetch: typeof fetch;
}

type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;
type Json = Record<string, unknown>;

const NAME = "app-store-connect";

const OPTIONS: Record<string, string> = {
    all: "Follow every page of a list",
    "dry-run": "Print the request instead of sending it",
    help: "Show help",
    json: "Request body as JSON, @file, or @- for stdin; flags are set on top of it",
};

class UsageError extends Error {}

// The client parses integers beyond 2^53 as BigInt, which JSON has no type for.
const toJson = (value: unknown): string =>
    JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item), 2);

function parseJson(text: string, label: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        throw new UsageError(`${label} is not valid JSON`);
    }
}

function readJson(value: string, label: string, io: CliIo): unknown {
    if (value === "@-") return parseJson(io.stdin(), label);
    return parseJson(value.startsWith("@") ? readFileSync(value.slice(1), "utf8") : value, label);
}

// Only JSON:API documents link to a next page, and those have no media type of their own.
function availableOptions(command: Command): string[] {
    return Object.keys(OPTIONS).filter((name) => {
        if (name === "all") return command.flags.limit !== undefined && command.accept === undefined;
        return name !== "json" || command.body !== undefined;
    });
}

function parseFlags(command: Command, args: string[]) {
    const options: ParseArgsOptionsConfig = {};
    for (const name of availableOptions(command)) options[name] = { type: name === "json" ? "string" : "boolean" };
    for (const [name, flag] of Object.entries(command.flags)) {
        options[name] = { type: flag.type === "boolean" ? "boolean" : "string", multiple: flag.list === true };
    }
    return parse(args, options);
}

function parse(args: string[], options: ParseArgsOptionsConfig) {
    try {
        return parseArgs({ args, options, allowPositionals: true, allowNegative: true });
    } catch (error) {
        throw new UsageError((error as Error).message);
    }
}

function flagValue(name: string, flag: Flag, raw: NonNullable<Values[string]>, io: CliIo): unknown {
    if (typeof raw === "boolean") return raw;
    if (flag.type === "json") return readJson(String(raw), `--${name}`, io);
    if (flag.type === "number") {
        const value = Number(raw);
        if (raw === "" || Number.isNaN(value)) throw new UsageError(`--${name} must be a number, got ${raw}`);
        return value;
    }
    // Commas separate query values and ids, but can be part of an attribute.
    const isSeparable = flag.list && (flag.query !== undefined || flag.resource !== undefined);
    const values = [raw].flat().map(String).flatMap((value) => (isSeparable ? value.split(",") : value));
    const invalid = values.find((value) => flag.enum && !flag.enum.includes(value));
    if (invalid !== undefined) throw new UsageError(`--${name} must be one of ${flag.enum!.join(", ")}; got ${invalid}`);
    const items = flag.resource ? values.map((id) => ({ type: flag.resource, id })) : values;
    return flag.list ? items : items[0];
}

function setPath(target: Json, path: string[], value: unknown): void {
    const [key, ...rest] = path as [string, ...string[]];
    if (rest.length === 0) target[key] = value;
    else setPath((target[key] ??= {}) as Json, rest, value);
}

function buildRequest(command: Command, args: string[], values: Values, io: CliIo): Json {
    const request: Json = Object.fromEntries(command.args.map((name, index) => [name, args[index]]));
    const body = (values.json === undefined ? {} : readJson(String(values.json), "--json", io)) as Json;
    for (const [name, flag] of Object.entries(command.flags)) {
        const raw = values[name];
        if (raw === undefined) {
            if (flag.required && flag.query) throw new UsageError(`--${name} is required`);
            continue;
        }
        const value = flagValue(name, flag, raw, io);
        if (flag.query) request[flag.query] = value;
        else setPath(body, flag.path!, value);
    }
    if (command.body?.type) {
        const identity = { type: command.body.type, ...(command.body.id ? { id: args[0] } : {}) };
        body.data = { ...identity, ...(body.data as Json | undefined) };
    } else if (command.body && body.data === undefined) {
        throw new UsageError("--id is required");
    }
    return { ...request, ...body };
}

type Method = (request: Json, options: { headers?: HeadersInit; query?: URLSearchParams }) => Promise<unknown>;

interface Page {
    data: unknown[];
    included?: unknown[];
    links: { next?: string };
}

// Apple pages with a cursor that only appears in the link to the next page.
async function fetchAll(method: Method, request: Json): Promise<Json> {
    const data: unknown[] = [];
    const included: unknown[] = [];
    let query: URLSearchParams | undefined;
    for (;;) {
        const page = (await method(request, { query })) as Page;
        data.push(...page.data);
        included.push(...(page.included ?? []));
        if (!page.links.next) return { data, ...(included.length > 0 ? { included } : {}) };
        const cursor = new URL(page.links.next).searchParams.get("cursor");
        if (!cursor || cursor === query?.get("cursor")) throw new Error(`cannot follow the next page: ${page.links.next}`);
        query = new URLSearchParams({ cursor });
    }
}

async function runCommand(path: string, command: Command, args: string[], io: CliIo): Promise<void> {
    const { values, positionals } = parseFlags(command, args);
    if (values.help) return io.stdout(commandHelp(path, command));
    if (positionals.length !== command.args.length) throw new UsageError(`usage: ${usage(path, command)}`);
    const request = buildRequest(command, positionals, values, io);

    const print: typeof fetch = async (input, init) => {
        io.stdout(`${init?.method} ${decodeURIComponent(String(input))}\n`);
        if (init?.body) io.stdout(`${toJson(JSON.parse(String(init.body)))}\n`);
        return new Response(null, { status: 204 });
    };
    const isDryRun = values["dry-run"] === true;
    const stored = isDryRun ? undefined : loadCredentials(io);
    const client = createClient({
        token: () => (stored ? createToken(stored.credentials) : ""),
        fetch: isDryRun ? print : io.fetch,
    });
    const [group, name] = command.call;
    const method = (client as unknown as Record<string, Record<string, Method>>)[group]![name]!;

    const result =
        values.all && !isDryRun
            ? await fetchAll(method, { limit: 200, ...request })
            : await method(request, { headers: command.accept ? { accept: command.accept } : undefined });
    if (result !== undefined) io.stdout(typeof result === "string" ? result : `${toJson(result)}\n`);
}

async function runUpload(args: string[], io: CliIo): Promise<void> {
    if (args.length !== 1 || args[0]!.startsWith("-")) {
        throw new UsageError(`usage: ${NAME} <assets> create ... | ${NAME} upload <file>`);
    }
    const asset = parseJson(io.stdin(), "stdin") as Parameters<typeof upload>[1];
    io.stdout(`${toJson(await upload(args[0]!, asset, io.fetch))}\n`);
}

const AUTH_COMMANDS: Record<string, string> = {
    login: "Ask for an API key, check it and store it",
    status: "Show which API key is used, and check it",
    logout: "Delete the stored API key",
};

// A key whose role cannot list apps is still a valid key.
async function checkCredentials(credentials: Env, io: CliIo): Promise<void> {
    const client = createClient({ token: () => createToken(credentials), fetch: io.fetch });
    try {
        await client.apps.list({ limit: 1 });
    } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 403) throw error;
    }
}

async function runAuth(args: string[], io: CliIo): Promise<void> {
    const [name, ...rest] = args;
    if (name === undefined || args.includes("--help")) return io.stdout(authHelp());
    if (!Object.hasOwn(AUTH_COMMANDS, name)) throw new UsageError(`unknown command auth ${name}; run ${NAME} auth --help`);
    const { values, positionals } = parse(rest, name === "login" ? { "use-keyring": { type: "boolean" } } : {});
    if (positionals.length > 0) throw new UsageError(`usage: ${NAME} auth ${name}`);

    const warn = (message: string) => io.stderr(`warning: ${message}\n`);
    if (name === "logout") {
        deleteCredentials(io, warn);
        return io.stdout("No API key is stored\n");
    }
    if (name === "login") {
        const credentials = await askCredentials(io.prompt);
        await checkCredentials(credentials, io);
        const location = saveCredentials(io, credentials, values["use-keyring"] as boolean | undefined, warn);
        io.stdout(`Stored the API key in ${location}\n`);
        if (usesEnvironment(io.env)) warn("the API key in the environment is used instead of the stored one");
        return;
    }
    const { source, credentials } = loadCredentials(io);
    await checkCredentials(credentials, io);
    const status = {
        source,
        keyId: credentials.APP_STORE_CONNECT_KEY_ID,
        issuerId: credentials.APP_STORE_CONNECT_ISSUER_ID,
    };
    io.stdout(`${toJson(status)}\n`);
}

const usage = (path: string, command: Command): string =>
    [NAME, path, ...command.args.map((name) => `<${name}>`), "[flags]"].join(" ");

function rows(entries: [string, string][]): string {
    const width = Math.max(...entries.map(([left]) => left.length));
    return entries.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`.trimEnd()).join("\n");
}

function flagHelp(flag: Flag): string {
    const type = flag.resource ? `id of ${flag.resource}` : (flag.enum?.join("|") ?? flag.type);
    return [type, flag.list ? "(list)" : "", flag.required ? "(required)" : ""].filter(Boolean).join(" ");
}

function commandHelp(path: string, command: Command): string {
    const flags = Object.entries(command.flags)
        .sort(([, a], [, b]) => Number(b.required ?? false) - Number(a.required ?? false))
        .map(([name, flag]): [string, string] => [`--${name}`, flagHelp(flag)]);
    const options = availableOptions(command).map((name): [string, string] => [`--${name}`, OPTIONS[name]!]);
    return [
        `Usage: ${usage(path, command)}`,
        `${command.http}${command.deprecated ? " (deprecated)" : ""}`,
        ...(flags.length > 0 ? [`Flags:\n${rows(flags)}`] : []),
        `Options:\n${rows(options)}\n`,
    ].join("\n\n");
}

const groupHelp = (group: string, commands: Record<string, Command>): string =>
    `Usage: ${NAME} ${group} <command> [flags]\n\nCommands:\n${rows(
        Object.entries(commands).map(([name, command]) => [name, command.http]),
    )}\n`;

const authHelp = (): string =>
    [
        `Usage: ${NAME} auth <command>`,
        `Commands:\n${rows(Object.entries(AUTH_COMMANDS))}`,
        `Options:\n${rows([
            ["--use-keyring", "login: fail when the OS keyring does not work, instead of using an unencrypted file"],
            ["--no-use-keyring", "login: store the key in an unencrypted file"],
        ])}\n`,
    ].join("\n\n");

const help = (): string =>
    [
        `Usage: ${NAME} <group> <command> [flags]`,
        `Groups:\n${Object.keys(table).map((group) => `  ${group}`).join("\n")}`,
        `Other commands:\n${rows([
            ["auth <command>", "Log in with an API key, show it or log out"],
            ["upload <file>", "Upload a file to the asset that a create command printed, read from stdin"],
        ])}`,
        `Environment, used instead of the key of auth login:\n${rows(Object.entries(CREDENTIALS))}`,
        `Add --help to a group or command for details.\n`,
    ].join("\n\n");

const version = (): string => JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function dispatch(argv: string[], io: CliIo): Promise<void> {
    const [group, name, ...args] = argv;
    if (group === undefined || group === "--help") return io.stdout(help());
    if (group === "--version") return io.stdout(`${version()}\n`);
    if (group === "auth") return runAuth(argv.slice(1), io);
    if (group === "upload") return runUpload(argv.slice(1), io);

    const commands = Object.hasOwn(table, group) ? table[group] : undefined;
    if (!commands) throw new UsageError(`unknown group ${group}; run ${NAME} --help`);
    if (name === undefined || name === "--help") return io.stdout(groupHelp(group, commands));
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) throw new UsageError(`unknown command ${group} ${name}; run ${NAME} ${group} --help`);
    return runCommand(`${group} ${name}`, command, args, io);
}

// The reason a network request failed is in the cause of fetch's own error.
function errorMessage(error: Error): string {
    if (!(error.cause instanceof Error)) return error.message;
    return `${error.message}: ${error.cause.message || (error.cause as NodeJS.ErrnoException).code}`;
}

/** Runs one command line and returns its exit code: 1 for a failure, 2 for wrong usage. */
export async function run(argv: string[], io: CliIo): Promise<number> {
    try {
        await dispatch(argv, io);
        return 0;
    } catch (error) {
        if (error instanceof ApiError) {
            const details = typeof error.details === "string" ? error.details : toJson(error.details);
            io.stderr(`error: HTTP ${error.status}\n${details ?? ""}\n`);
            return 1;
        }
        io.stderr(`error: ${errorMessage(error as Error)}\n`);
        return error instanceof UsageError || error instanceof CredentialsError ? 2 : 1;
    }
}
