// Where the API key comes from: the environment, or what `auth login` stored in
// the keyring of the operating system or in a file that only its owner can read.
// Both hold the names and values of the environment variables as JSON, with the
// access token that was last signed with the key.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CREDENTIALS, type Credentials, CredentialsError, createToken, type Env, isCurrentToken } from "./auth.js";
import type { Keyring } from "./keyring.js";

export type Prompt = (question: string) => Promise<string>;

export interface Stores {
    env: Env;
    /** Only on macOS, Linux and Windows. */
    keyring?: Keyring;
}

interface ApiKey {
    source: string;
    credentials: Env;
    accessToken?: string;
}

interface StoredApiKey extends ApiKey {
    write: (json: string) => void;
}

export interface Session {
    source: string;
    credentials: Env;
    /** The token for the next request. */
    token: () => string;
}

export const configDirectory = (env: Env): string =>
    join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "app-store-connect");

const filePath = (env: Env): string => join(configDirectory(env), "credentials.json");

/** One variable is enough to use the environment, so that two API keys are never mixed. */
export const usesEnvironment = (env: Env): boolean => Object.keys(CREDENTIALS).some((name) => env[name]);

const serialize = (credentials: Env, accessToken: string): string => JSON.stringify({ ...credentials, accessToken }, null, 2);

function parseStored(source: string, json: string, write: StoredApiKey["write"]): StoredApiKey {
    try {
        const { accessToken, ...credentials } = JSON.parse(json);
        return { source, credentials, accessToken, write };
    } catch {
        throw new CredentialsError(`the API key in ${source} is damaged; run app-store-connect auth login`);
    }
}

function readStored({ env, keyring }: Stores): StoredApiKey | undefined {
    const path = filePath(env);
    if (existsSync(path)) return parseStored(path, readFileSync(path, "utf8"), (json) => void writeFile(path, json));
    const json = keyring?.read();
    return keyring && json !== undefined ? parseStored(keyring.name, json, keyring.write) : undefined;
}

const isSameKey = (a: Env, b: Env): boolean => Object.keys(CREDENTIALS).every((name) => a[name] === b[name]);

/**
 * Signs a token and stores it with its API key, unless another process did that
 * first. A key that was replaced or deleted in the meantime is not written back,
 * and one from the environment is never stored. Storing only saves work for the
 * next command, so the token is also good when that fails.
 */
function renewToken(stores: Stores, credentials: Env): string {
    const token = createToken(credentials);
    if (usesEnvironment(stores.env)) return token;
    try {
        const stored = readStored(stores);
        if (!stored || !isSameKey(stored.credentials, credentials)) return token;
        if (stored.accessToken && isCurrentToken(stored.accessToken)) return stored.accessToken;
        stored.write(serialize(credentials, token));
    } catch {
        return token;
    }
    return token;
}

/** Finds the API key, and uses one token for every request until it is about to expire. */
export function openSession(stores: Stores): Session {
    const apiKey: ApiKey | undefined = usesEnvironment(stores.env) ? { source: "environment", credentials: stores.env } : readStored(stores);
    if (!apiKey) {
        const names = Object.keys(CREDENTIALS).join(", ");
        throw new CredentialsError(`run app-store-connect auth login, or set ${names} in the environment`);
    }
    const { source, credentials } = apiKey;
    let token = apiKey.accessToken;
    return {
        source,
        credentials,
        token: () => {
            if (!token || !isCurrentToken(token)) token = renewToken(stores, credentials);
            return token;
        },
    };
}

type Warn = (message: string) => void;

// A key in the file is used before the one in the keyring.
function deleteUnusedItem(keyring: Keyring | undefined, warn: Warn): void {
    try {
        keyring?.delete();
    } catch (error) {
        warn(`${(error as Error).message}; an API key stored there before is not deleted`);
    }
}

export function deleteCredentials({ env, keyring }: Stores, warn: Warn): void {
    const path = filePath(env);
    if (!existsSync(path)) return keyring?.delete();
    rmSync(path, { force: true });
    deleteUnusedItem(keyring, warn);
}

function writeKeyring(keyring: Keyring | undefined, json: string): string {
    if (!keyring) throw new CredentialsError(`there is no support for an OS keyring on ${process.platform}`);
    keyring.write(json);
    if (keyring.read() !== json) throw new CredentialsError(`the ${keyring.name} did not store the API key`);
    return keyring.name;
}

// Replaces the file in one step, because other commands read it at any time. A
// file that exists would also keep its own permissions when it is written to.
function writeFile(path: string, json: string): string {
    const replacement = `${path}.${randomUUID()}`;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
        writeFileSync(replacement, json, { mode: 0o600, flag: "wx" });
        renameSync(replacement, path);
    } finally {
        rmSync(replacement, { force: true });
    }
    return path;
}

/**
 * Stores the key and its token where `openSession` finds them first, and returns
 * where that is. Without a choice for or against the keyring, the file is the
 * fallback. Only a choice for the keyring installs what it needs.
 */
export function saveCredentials(stores: Stores, credentials: Credentials, accessToken: string, useKeyring: boolean | undefined, warn: Warn): string {
    const { env, keyring } = stores;
    const path = filePath(env);
    const json = serialize(credentials, accessToken);
    if (useKeyring === false) {
        writeFile(path, json);
        deleteUnusedItem(keyring, warn);
        return path;
    }
    try {
        if (useKeyring) keyring?.install?.();
        const location = writeKeyring(keyring, json);
        rmSync(path, { force: true });
        return location;
    } catch (error) {
        if (useKeyring) throw error;
        warn(`${(error as Error).message}. The API key is stored in an unencrypted file instead`);
        return writeFile(path, json);
    }
}

// A file dragged into a terminal is pasted with quotes or escaped spaces.
function readPath(answer: string): string {
    const unquoted = answer.replace(/^(['"])(.*)\1$/, "$2");
    const path = process.platform === "win32" ? unquoted : unquoted.replace(/\\(.)/g, "$1");
    return path.replace(/^~(?=[/\\])/, homedir());
}

async function ask(prompt: Prompt, label: string, fallback?: string): Promise<string> {
    const answer = (await prompt(fallback ? `${label} [${fallback}]: ` : `${label}: `)).trim() || fallback;
    if (!answer) throw new CredentialsError(`${label} is required`);
    return answer;
}

export async function askCredentials(prompt: Prompt): Promise<Credentials> {
    const path = readPath(await ask(prompt, "Path to the AuthKey_<key id>.p8 file"));
    const privateKey = readFileSync(path, "utf8");
    const [, keyId] = basename(path).match(/^AuthKey_(\w+)\.p8$/) ?? [];
    return {
        APP_STORE_CONNECT_KEY_ID: await ask(prompt, "Key ID", keyId),
        APP_STORE_CONNECT_ISSUER_ID: await ask(prompt, "Issuer ID"),
        APP_STORE_CONNECT_PRIVATE_KEY: privateKey,
    };
}
