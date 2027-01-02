// One item in the keyring of the operating system, through the tool it has for
// that: `security` on macOS, and `secret-tool` of libsecret on Linux. Windows has
// no tool that reads a secret back, so there a native Node module does it.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CredentialsError } from "./auth.js";

export interface Keyring {
    name: string;
    read: () => string | undefined;
    write: (value: string) => void;
    delete: () => void;
    /** Installs what the keyring needs, when that does not come with the system. */
    install?: () => void;
}

class MissingToolError extends CredentialsError {}

const SERVICE = "app-store-connect-cli";
const ACCOUNT = "api-key";

const encode = (value: string): string => Buffer.from(value).toString("base64");
const decode = (value: string): string => Buffer.from(value, "base64").toString("utf8");

interface ToolOptions extends Pick<SpawnSyncOptions, "cwd" | "shell"> {
    /** Secrets go through stdin, because other processes can see arguments. */
    input?: string;
    /** Whether a failure only means that the item does not exist. */
    isNotFound?: (status: number | null, stderr: string) => boolean;
    /** How to install a tool that does not come with the system. */
    installHint?: string;
}

function runTool(name: string, command: string, args: string[], { isNotFound, installHint, ...options }: ToolOptions): string | undefined {
    const { status, stdout, stderr, error } = spawnSync(command, args, { ...options, encoding: "utf8" });
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new MissingToolError([`${command} is not installed`, installHint].filter(Boolean).join("; "));
    }
    if (error) throw new CredentialsError(`cannot use the ${name}: ${error.message}`);
    if (status === 0) return stdout.trim();
    if (isNotFound?.(status, stderr)) return undefined;
    throw new CredentialsError(`cannot use the ${name}: ${stderr.trim() || `${command} exited with ${status}`}`);
}

const MAC = "macOS Keychain";
const MAC_ITEM = ["-s", SERVICE, "-a", ACCOUNT];
const security = (args: string[], input?: string) => runTool(MAC, "/usr/bin/security", args, { input, isNotFound: (status) => status === 44 });

export const macKeyring: Keyring = {
    name: MAC,
    read: () => {
        const value = security(["find-generic-password", ...MAC_ITEM, "-w"]);
        return value === undefined ? undefined : decode(value);
    },
    write: (value) => void security(["-i"], `add-generic-password -U ${MAC_ITEM.join(" ")} -w ${encode(value)}\n`),
    delete: () => void security(["delete-generic-password", ...MAC_ITEM]),
};

const LINUX = "Linux keyring";
const LINUX_ITEM = ["service", SERVICE, "account", ACCOUNT];
const LINUX_INSTALL_HINT =
    "install it with sudo apt-get install libsecret-tools (Debian, Ubuntu), sudo dnf install libsecret (Fedora), " +
    "sudo pacman -S libsecret (Arch) or apk add libsecret (Alpine)";
const secretTool = (args: string[], options: ToolOptions = {}) =>
    runTool(LINUX, "secret-tool", args, { ...options, installHint: LINUX_INSTALL_HINT });

// Without the tool there is no item to read or delete.
function ifInstalled<T>(action: () => T): T | undefined {
    try {
        return action();
    } catch (error) {
        if (error instanceof MissingToolError) return undefined;
        throw error;
    }
}

export const linuxKeyring: Keyring = {
    name: LINUX,
    read: () => {
        const value = ifInstalled(() => secretTool(["lookup", ...LINUX_ITEM], { isNotFound: (status) => status === 1 }));
        return value === undefined ? undefined : decode(value);
    },
    write: (value) => void secretTool(["store", "--label=App Store Connect API key", ...LINUX_ITEM], { input: encode(value) }),
    delete: () => void ifInstalled(() => secretTool(["clear", ...LINUX_ITEM], { isNotFound: (status, stderr) => status === 1 && stderr === "" })),
};

const WINDOWS = "Windows Credential Manager";
const MODULE = "@napi-rs/keyring";
const MODULE_VERSION = "2.1.3";

interface Entry {
    getSecret: () => number[] | null;
    setSecret: (secret: Uint8Array) => void;
    deleteCredential: () => boolean;
}

/**
 * Keeps the native module in `directory`, apart from the CLI: only Windows needs
 * it, and only for a login that asks for the keyring.
 */
export function windowsKeyring(directory: string): Keyring {
    const root = join(directory, "native");
    const load = createRequire(join(root, "package.json"));
    const openEntry = (): Entry => {
        let Entry: new (service: string, account: string) => Entry;
        try {
            ({ Entry } = load(join(root, "node_modules", MODULE)));
        } catch {
            throw new MissingToolError(`${MODULE} is not installed, which app-store-connect auth login --use-keyring does`);
        }
        return new Entry(SERVICE, ACCOUNT);
    };
    const use = <T>(action: (entry: Entry) => T): T => {
        const entry = openEntry();
        try {
            return action(entry);
        } catch (error) {
            throw new CredentialsError(`cannot use the ${WINDOWS}: ${(error as Error).message}`);
        }
    };
    return {
        name: WINDOWS,
        read: () => {
            const secret = ifInstalled(() => use((entry) => entry.getSecret()));
            return secret ? Buffer.from(secret).toString("utf8") : undefined;
        },
        write: (value) => use((entry) => entry.setSecret(Buffer.from(value))),
        delete: () => void ifInstalled(() => use((entry) => entry.deleteCredential())),
        install: () => {
            if (ifInstalled(openEntry)) return;
            mkdirSync(root, { recursive: true });
            writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, dependencies: { [MODULE]: MODULE_VERSION } }));
            runTool(WINDOWS, "npm install --ignore-scripts --no-audit --no-fund --loglevel=error", [], { cwd: root, shell: true });
        },
    };
}

export function systemKeyring(directory: string): Keyring | undefined {
    if (process.platform === "darwin") return macKeyring;
    if (process.platform === "linux") return linuxKeyring;
    if (process.platform === "win32") return windowsKeyring(directory);
    return undefined;
}
