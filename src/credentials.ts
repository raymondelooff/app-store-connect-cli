// Where the API key comes from: the environment, or what `auth login` stored in
// the keyring of the operating system or in a file that only its owner can read.
// Both hold the names and values of the environment variables as JSON.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CREDENTIALS, type Credentials, CredentialsError, type Env } from "./auth.js";
import type { Keyring } from "./keyring.js";

export type Prompt = (question: string) => Promise<string>;

export interface Stores {
    env: Env;
    /** Only on macOS and Linux. */
    keyring?: Keyring;
}

function filePath(env: Env): string {
    return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "app-store-connect", "credentials.json");
}

/** One variable is enough to use the environment, so that two API keys are never mixed. */
export const usesEnvironment = (env: Env): boolean => Object.keys(CREDENTIALS).some((name) => env[name]);

function readStored({ env, keyring }: Stores): { source: string; json: string } | undefined {
    const path = filePath(env);
    if (existsSync(path)) return { source: path, json: readFileSync(path, "utf8") };
    const json = keyring?.read();
    return keyring && json !== undefined ? { source: keyring.name, json } : undefined;
}

export function loadCredentials(stores: Stores): { source: string; credentials: Env } {
    if (usesEnvironment(stores.env)) return { source: "environment", credentials: stores.env };
    const stored = readStored(stores);
    if (!stored) {
        const names = Object.keys(CREDENTIALS).join(", ");
        throw new CredentialsError(`run app-store-connect auth login, or set ${names} in the environment`);
    }
    try {
        return { source: stored.source, credentials: JSON.parse(stored.json) };
    } catch {
        throw new CredentialsError(`the API key in ${stored.source} is damaged; run app-store-connect auth login`);
    }
}

type Warn = (message: string) => void;

export function deleteCredentials({ env, keyring }: Stores, warn: Warn): void {
    const path = filePath(env);
    const isInFile = existsSync(path);
    rmSync(path, { force: true });
    try {
        keyring?.delete();
    } catch (error) {
        if (!isInFile) throw error;
        warn(`${(error as Error).message}; an API key stored there before is not deleted`);
    }
}

function writeKeyring(keyring: Keyring | undefined, json: string): string {
    if (!keyring) throw new CredentialsError(`there is no support for an OS keyring on ${process.platform}`);
    keyring.write(json);
    if (keyring.read() !== json) throw new CredentialsError(`the ${keyring.name} did not store the API key`);
    return keyring.name;
}

function writeFile(path: string, json: string): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // A file that exists keeps its own permissions when it is written to.
    rmSync(path, { force: true });
    writeFileSync(path, json, { mode: 0o600, flag: "wx" });
    return path;
}

/**
 * Stores the key where `loadCredentials` finds it first, and returns where that
 * is. Without a choice for or against the keyring, the file is the fallback.
 */
export function saveCredentials({ env, keyring }: Stores, credentials: Credentials, useKeyring: boolean | undefined, warn: Warn): string {
    const path = filePath(env);
    const json = JSON.stringify(credentials, null, 2);
    if (useKeyring === false) return writeFile(path, json);
    try {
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
