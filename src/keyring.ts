// One item in the keyring of the operating system, through the tool it has for
// that: `security` on macOS, and `secret-tool` of libsecret on Linux.
import { spawnSync } from "node:child_process";
import { CredentialsError } from "./auth.js";

export interface Keyring {
    name: string;
    read: () => string | undefined;
    write: (value: string) => void;
    delete: () => void;
}

class MissingToolError extends CredentialsError {}

const SERVICE = "app-store-connect-cli";
const ACCOUNT = "api-key";

const encode = (value: string): string => Buffer.from(value).toString("base64");
const decode = (value: string): string => Buffer.from(value, "base64").toString("utf8");

interface ToolOptions {
    /** Secrets go through stdin, because other processes can see arguments. */
    input?: string;
    /** Whether a failure only means that the item does not exist. */
    isNotFound?: (status: number | null, stderr: string) => boolean;
}

function runTool(name: string, command: string, args: string[], { input, isNotFound }: ToolOptions): string | undefined {
    const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: "utf8", input });
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new MissingToolError(`${command} is not installed`);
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
const secretTool = (args: string[], options: ToolOptions = {}) => runTool(LINUX, "secret-tool", args, options);

// Without secret-tool there is no item to read or delete.
function ifInstalled(action: () => string | undefined): string | undefined {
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

export function systemKeyring(): Keyring | undefined {
    if (process.platform === "darwin") return macKeyring;
    if (process.platform === "linux") return linuxKeyring;
    return undefined;
}
