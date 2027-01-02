// Runs command lines against a mock fetch: the request each one sends, and
// what is printed for the response.
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialsError } from "../src/auth.js";
import { run } from "../src/cli.js";
import { table } from "../src/cli/table.js";
import { type Keyring, linuxKeyring, windowsKeyring } from "../src/keyring.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const credentials = {
    APP_STORE_CONNECT_ISSUER_ID: "issuer",
    APP_STORE_CONNECT_KEY_ID: "key",
    APP_STORE_CONNECT_PRIVATE_KEY: pem,
};

const json = (body: unknown, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const networkError = () => new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });

function cli({ replies = [json({ data: [] })] as (Response | Error)[], env = credentials as Record<string, string>, stdin = "", answers = [] as string[], keyring = undefined as Keyring | undefined } = {}) {
    const requests: Request[] = [];
    const questions: string[] = [];
    let stdout = "";
    let stderr = "";
    const io = {
        stdout: (text: string) => void (stdout += text),
        stderr: (text: string) => void (stderr += text),
        stdin: () => stdin,
        prompt: async (question: string) => {
            questions.push(question);
            const answer = answers.shift();
            if (answer === undefined) throw new Error("unexpected question");
            return answer;
        },
        env,
        keyring,
        fetch: (async (input, init) => {
            requests.push(new Request(input, init));
            const reply = replies.shift();
            if (!reply) throw new Error("unexpected request");
            if (reply instanceof Error) throw reply;
            return reply;
        }) as typeof fetch,
    };
    return { run: (...argv: string[]) => run(argv, io), requests, questions, stdout: () => stdout, stderr: () => stderr };
}

const skipDelays = () => vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void) => setImmediate(done)) as never);

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe("requests", () => {
    it("restores Apple's parameter names", async () => {
        const c = cli();

        expect(await c.run("apps", "list", "--filter-bundle-id", "a,b", "--filter-app-store-versions-platform", "IOS", "--limit-builds", "3")).toBe(0);

        const url = new URL(c.requests[0]!.url);
        expect(url.origin + url.pathname).toBe("https://api.appstoreconnect.apple.com/v1/apps");
        expect(Object.fromEntries(url.searchParams)).toEqual({
            "filter[bundleId]": "a,b",
            "filter[appStoreVersions.platform]": "IOS",
            "limit[builds]": "3",
        });
    });

    it("builds a resource from attribute and relationship flags", async () => {
        const c = cli({ replies: [json({ data: { id: "v1" } }, 201)] });

        await c.run("app-store-versions", "create", "--platform", "IOS", "--version-string", "1.2", "--no-uses-idfa", "--app", "42");

        expect(c.requests[0]!.method).toBe("POST");
        expect(await c.requests[0]!.json()).toEqual({
            data: {
                type: "appStoreVersions",
                attributes: { platform: "IOS", versionString: "1.2", usesIdfa: false },
                relationships: { app: { data: { type: "apps", id: "42" } } },
            },
        });
    });

    it("repeats the id of an updated resource, and sets flags on top of --json", async () => {
        const c = cli({ replies: [json({ data: {} })] });

        await c.run("app-store-version-localizations", "update", "l1", "--keywords", "a,b", "--json", '{"data":{"attributes":{"whatsNew":"New","keywords":"x"}}}');

        expect(await c.requests[0]!.json()).toEqual({
            data: { type: "appStoreVersionLocalizations", id: "l1", attributes: { whatsNew: "New", keywords: "a,b" } },
        });
    });

    it("links resources by id", async () => {
        const c = cli({ replies: [new Response(null, { status: 204 })] });

        expect(await c.run("beta-groups", "add-beta-testers", "g1", "--id", "t1", "--id", "t2,t3")).toBe(0);

        expect(await c.requests[0]!.json()).toEqual({ data: ["t1", "t2", "t3"].map((id) => ({ type: "betaTesters", id })) });
        expect(c.stdout()).toBe("");
    });

    it("prints a dry run without credentials or a request", async () => {
        const c = cli({ env: {} });

        expect(await c.run("builds", "update", "b1", "--expired", "--dry-run")).toBe(0);

        expect(c.requests).toHaveLength(0);
        expect(c.stdout()).toContain("PATCH https://api.appstoreconnect.apple.com/v1/builds/b1");
        expect(c.stdout()).toContain('"expired": true');
    });

    it("retries a rate-limited create, but not one that failed on the server", async () => {
        skipDelays();
        const limited = cli({ replies: [json({}, 429, { "retry-after": "1" }), json({ data: {} }, 201)] });
        const failed = cli({ replies: [json({}, 503)] });

        expect(await limited.run("beta-groups", "create", "--name", "QA", "--app", "42")).toBe(0);
        expect(await failed.run("beta-groups", "create", "--name", "QA", "--app", "42")).toBe(1);

        expect(limited.requests).toHaveLength(2);
        expect(failed.requests).toHaveLength(1);
    });

    it("retries a read after a network error, but not a create", async () => {
        skipDelays();
        const read = cli({ replies: [networkError(), json({ data: [] })] });
        const create = cli({ replies: [networkError()] });

        expect(await read.run("apps", "list")).toBe(0);
        expect(await create.run("beta-groups", "create", "--name", "QA", "--app", "42")).toBe(1);

        expect(read.requests).toHaveLength(2);
        expect(create.requests).toHaveLength(1);
        expect(create.stderr()).toBe("error: fetch failed: read ECONNRESET\n");
    });
});

describe("credentials", () => {
    it.each([
        ["a PEM file", pem],
        ["one line", pem.replaceAll("\n", " ")],
        ["escaped newlines", pem.replaceAll("\n", "\\n")],
    ])("signs a token with a private key from %s", async (_, key) => {
        const c = cli({ env: { ...credentials, APP_STORE_CONNECT_PRIVATE_KEY: key } });
        await c.run("apps", "list");

        const token = c.requests[0]!.headers.get("authorization")!.replace("Bearer ", "");
        const [header, payload, signature] = token.split(".") as [string, string, string];
        const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());

        expect(decode(header)).toEqual({ alg: "ES256", kid: "key", typ: "JWT" });
        expect(decode(payload)).toMatchObject({ iss: "issuer", aud: "appstoreconnect-v1" });
        expect(decode(payload).iat).toBeLessThanOrEqual(Date.now() / 1000 - 60);
        expect(decode(payload).exp - decode(payload).iat).toBeLessThanOrEqual(1200);
        const signed = Buffer.from(`${header}.${payload}`);
        expect(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
    });

    it("names what is missing, and never prints a key it cannot read", async () => {
        const missing = cli({ env: { APP_STORE_CONNECT_KEY_ID: "key" } });
        const broken = cli({ env: { ...credentials, APP_STORE_CONNECT_PRIVATE_KEY: "c2VjcmV0" } });

        expect(await missing.run("apps", "list")).toBe(2);
        expect(await broken.run("apps", "list")).toBe(2);

        expect(missing.stderr()).toBe("error: set APP_STORE_CONNECT_ISSUER_ID, APP_STORE_CONNECT_PRIVATE_KEY in the environment\n");
        expect(broken.stderr()).not.toContain("c2VjcmV0");
    });
});

describe("auth", () => {
    const setup = () => {
        const directory = mkdtempSync(join(tmpdir(), "app-store-connect-cli-"));
        const keyFile = join(directory, "AuthKey_ABC123.p8");
        writeFileSync(keyFile, pem);
        const env = { XDG_CONFIG_HOME: join(directory, "config") };
        return { directory, env, keyFile, stored: join(env.XDG_CONFIG_HOME, "app-store-connect", "credentials.json") };
    };
    const fakeKeyring = (): Keyring => {
        let item: string | undefined;
        return { name: "fake keyring", read: () => item, write: (value) => void (item = value), delete: () => void (item = undefined) };
    };
    const tokenOf = (request: Request) => request.headers.get("authorization")!.replace("Bearer ", "");
    const keyIdOf = (request: Request) => JSON.parse(Buffer.from(tokenOf(request).split(".")[0]!, "base64url").toString()).kid;
    const MINUTE = 60_000;
    const setTime = (time: number) => vi.spyOn(Date, "now").mockReturnValue(time);

    it("stores a key that Apple accepts, and uses it until logout", async () => {
        const { env, keyFile, stored } = setup();
        const login = cli({ env, answers: [keyFile, "", " issuer "] });
        const list = cli({ env });
        const status = cli({ env });

        expect(await login.run("auth", "login")).toBe(0);
        expect(await list.run("apps", "list")).toBe(0);
        expect(await status.run("auth", "status")).toBe(0);

        expect(login.questions[1]).toBe("Key ID [ABC123]: ");
        expect(login.requests).toHaveLength(1);
        expect(JSON.parse(readFileSync(stored, "utf8"))).toEqual({
            APP_STORE_CONNECT_KEY_ID: "ABC123",
            APP_STORE_CONNECT_ISSUER_ID: "issuer",
            APP_STORE_CONNECT_PRIVATE_KEY: pem,
            accessToken: tokenOf(login.requests[0]!),
        });
        expect(keyIdOf(list.requests[0]!)).toBe("ABC123");
        expect(JSON.parse(status.stdout())).toEqual({ source: stored, keyId: "ABC123", issuerId: "issuer" });

        expect(await cli({ env }).run("auth", "logout")).toBe(0);
        expect(existsSync(stored)).toBe(false);
        const after = cli({ env });
        expect(await after.run("apps", "list")).toBe(2);
        expect(after.stderr()).toContain("run app-store-connect auth login, or set APP_STORE_CONNECT_ISSUER_ID");
    });

    it.skipIf(process.platform === "win32")("keeps the stored key readable by its owner only, also when it is replaced", async () => {
        const { env, keyFile, stored } = setup();
        await cli({ env, answers: [keyFile, "", "issuer"] }).run("auth", "login");
        expect(statSync(stored).mode & 0o777).toBe(0o600);

        writeFileSync(stored, "{}");
        chmodSync(stored, 0o644);
        expect(await cli({ env, answers: [keyFile, "", "other"] }).run("auth", "login")).toBe(0);

        expect(statSync(stored).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(stored, "utf8")).APP_STORE_CONNECT_ISSUER_ID).toBe("other");
    });

    it("stores the key in the keyring instead of a file", async () => {
        const { env, keyFile, stored } = setup();
        const keyring = fakeKeyring();
        const answers = () => [keyFile, "", "issuer"];
        const list = cli({ env, keyring });
        const status = cli({ env, keyring });

        expect(await cli({ env, answers: answers() }).run("auth", "login")).toBe(0);
        expect(await cli({ env, keyring, answers: answers() }).run("auth", "login")).toBe(0);
        expect(await list.run("apps", "list")).toBe(0);
        expect(await status.run("auth", "status")).toBe(0);

        expect(existsSync(stored)).toBe(false);
        expect(keyIdOf(list.requests[0]!)).toBe("ABC123");
        expect(JSON.parse(status.stdout()).source).toBe("fake keyring");

        expect(await cli({ env, keyring }).run("auth", "logout")).toBe(0);
        expect(keyring.read()).toBeUndefined();
    });

    it("moves the key out of the keyring with --no-use-keyring, but not when Apple rejects the new key", async () => {
        const { env, keyFile, stored } = setup();
        const keyring = fakeKeyring();
        const login = (reply: Response, ...flags: string[]) => {
            const c = cli({ env, keyring, answers: [keyFile, "", "issuer"], replies: [reply] });
            return { ...c, code: c.run("auth", "login", ...flags) };
        };
        expect(await login(json({ data: [] })).code).toBe(0);

        expect(await login(json({ errors: [] }, 401), "--no-use-keyring").code).toBe(1);
        expect(keyring.read()).toBeDefined();
        expect(existsSync(stored)).toBe(false);

        const optOut = login(json({ data: [] }), "--no-use-keyring");
        expect(await optOut.code).toBe(0);
        expect(optOut.stderr()).toBe("");
        expect(keyring.read()).toBeUndefined();
        expect(JSON.parse(readFileSync(stored, "utf8")).APP_STORE_CONNECT_KEY_ID).toBe("ABC123");
    });

    it("falls back to a file with a warning when the keyring does not work, unless --use-keyring requires it", async () => {
        const { env, keyFile, stored } = setup();
        const locked = () => {
            throw new CredentialsError("the keyring is locked");
        };
        const keyring = { name: "fake keyring", read: locked, write: locked, delete: locked };
        const forgetful = { ...fakeKeyring(), write: () => {} };
        const login = (...flags: string[]) => {
            const c = cli({ env, keyring, answers: [keyFile, "", "issuer"] });
            return { ...c, code: c.run("auth", "login", ...flags) };
        };

        const required = login("--use-keyring");
        expect(await required.code).toBe(2);
        expect(required.stderr()).toBe("error: the keyring is locked\n");
        expect(existsSync(stored)).toBe(false);

        const fallback = login();
        expect(await fallback.code).toBe(0);
        expect(fallback.stderr()).toBe("warning: the keyring is locked. The API key is stored in an unencrypted file instead\n");
        expect(await cli({ env, keyring }).run("apps", "list")).toBe(0);

        const logout = cli({ env, keyring });
        expect(await logout.run("auth", "logout")).toBe(0);
        expect(logout.stderr()).toContain("an API key stored there before is not deleted");
        expect(existsSync(stored)).toBe(false);
        expect(await cli({ env, keyring }).run("auth", "logout")).toBe(2);

        const optOut = login("--no-use-keyring");
        expect(await optOut.code).toBe(0);
        expect(optOut.stderr()).toBe("warning: the keyring is locked; an API key stored there before is not deleted\n");
        expect(existsSync(stored)).toBe(true);

        const lost = cli({ env, keyring: forgetful, answers: [keyFile, "", "issuer"] });
        expect(await lost.run("auth", "login", "--use-keyring")).toBe(2);
        expect(lost.stderr()).toContain("did not store the API key");
    });

    it.each(["the keyring", "a file"])("uses the token in %s until it is about to expire, and then replaces it", async (store) => {
        const { env, keyFile, stored } = setup();
        const keyring = store === "the keyring" ? fakeKeyring() : undefined;
        const readToken = () => JSON.parse(keyring?.read() ?? readFileSync(stored, "utf8")).accessToken;
        const send = async (...argv: string[]) => {
            const c = cli({ env, keyring, answers: [keyFile, "", "issuer"] });
            expect(await c.run(...argv)).toBe(0);
            return tokenOf(c.requests[0]!);
        };
        const start = Date.now();

        setTime(start);
        const first = await send("auth", "login");
        setTime(start + 8 * MINUTE);
        expect(await send("apps", "list")).toBe(first);
        expect(await send("auth", "status")).toBe(first);

        setTime(start + 9 * MINUTE);
        const second = await send("apps", "list");
        expect(second).not.toBe(first);
        expect(readToken()).toBe(second);
        expect(await send("apps", "list")).toBe(second);

        setTime(start);
        expect(await send("apps", "list")).not.toBe(second);
    });

    it("signs and stores a token for a stored key that has none", async () => {
        const { env } = setup();
        const keyring = fakeKeyring();
        keyring.write(JSON.stringify(credentials));
        const list = cli({ env, keyring });

        expect(await list.run("apps", "list")).toBe(0);

        expect(JSON.parse(keyring.read()!)).toEqual({ ...credentials, accessToken: tokenOf(list.requests[0]!) });
    });

    it("sends one token for every page, and replaces it during a long run", async () => {
        const page = (cursor?: string) => json({ data: [], links: { next: cursor && `https://api.appstoreconnect.apple.com/v1/builds?cursor=${cursor}` } });
        const start = Date.now();
        const replies = [page("a"), page("b"), page()];
        const c = cli({ replies });
        vi.spyOn(Date, "now").mockImplementation(() => start + (replies.length === 1 ? 9 * MINUTE : 0));

        expect(await c.run("builds", "list", "--all")).toBe(0);

        const [first, second, third] = c.requests.map(tokenOf);
        expect(second).toBe(first);
        expect(third).not.toBe(first);
    });

    it("does not write back a key that was replaced or deleted during a run", async () => {
        const { env } = setup();
        const start = Date.now();
        const other = JSON.stringify({ ...credentials, APP_STORE_CONNECT_KEY_ID: "other" });

        for (const change of [(keyring: Keyring) => keyring.write(other), (keyring: Keyring) => keyring.delete()]) {
            const keyring = fakeKeyring();
            keyring.write(JSON.stringify(credentials));
            const next = "https://api.appstoreconnect.apple.com/v1/builds?cursor=a";
            const replies = [json({ data: [], links: { next } }), json({ data: [], links: {} })];
            const c = cli({ env, keyring, replies });
            let expected: string | undefined;
            vi.spyOn(Date, "now").mockImplementation(() => {
                if (replies.length === 2) return start;
                change(keyring);
                expected = keyring.read();
                return start + 9 * MINUTE;
            });

            expect(await c.run("builds", "list", "--all")).toBe(0);

            expect(keyIdOf(c.requests[1]!)).toBe("key");
            expect(keyring.read()).toBe(expected);
        }
    });

    it("sends a request when its token cannot be stored", async () => {
        const { env } = setup();
        const write = () => {
            throw new CredentialsError("the keyring is locked");
        };
        const c = cli({ env, keyring: { ...fakeKeyring(), read: () => JSON.stringify(credentials), write } });

        expect(await c.run("apps", "list")).toBe(0);
        expect(c.stderr()).toBe("");
    });

    it("leaves nothing but the stored key when it replaces the file", async () => {
        const { env, keyFile, stored } = setup();
        const login = () => cli({ env, answers: [keyFile, "", "issuer"] }).run("auth", "login");

        expect(await login()).toBe(0);
        expect(await login()).toBe(0);

        expect(readdirSync(join(stored, ".."))).toEqual(["credentials.json"]);
    });

    it("does not read the keyring when the environment has a key, or for a dry run", async () => {
        const read = vi.fn<Keyring["read"]>();
        const keyring = { ...fakeKeyring(), read };

        expect(await cli({ keyring }).run("apps", "list")).toBe(0);
        expect(await cli({ env: {}, keyring }).run("apps", "list", "--dry-run")).toBe(0);

        expect(read).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")("keeps the Linux item through secret-tool, with the secret on stdin", () => {
        const { directory } = setup();
        const script = `#!/bin/sh
echo "$@" >> "${directory}/calls"
case "$1" in
    store) cat > "${directory}/item" ;;
    lookup) cat "${directory}/item" 2>/dev/null || exit 1 ;;
    clear) rm "${directory}/item" 2>/dev/null || exit 1 ;;
esac
`;
        writeFileSync(join(directory, "secret-tool"), script, { mode: 0o755 });
        vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);

        expect(linuxKeyring.read()).toBeUndefined();
        linuxKeyring.write("secret\n");
        expect(linuxKeyring.read()).toBe("secret\n");
        linuxKeyring.delete();
        expect(linuxKeyring.read()).toBeUndefined();
        expect(() => linuxKeyring.delete()).not.toThrow();

        const calls = readFileSync(join(directory, "calls"), "utf8");
        expect(calls).toContain("store --label=App Store Connect API key service app-store-connect-cli account api-key");
        expect(calls).not.toContain(Buffer.from("secret\n").toString("base64"));
    });

    it.skipIf(process.platform === "win32")("reports a Linux keyring that cannot be reached", () => {
        const { directory } = setup();
        writeFileSync(join(directory, "secret-tool"), "#!/bin/sh\necho 'no D-Bus' >&2\nexit 1\n", { mode: 0o755 });
        vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);

        expect(linuxKeyring.read()).toBeUndefined();
        expect(() => linuxKeyring.write("secret")).toThrow("cannot use the Linux keyring: no D-Bus");
        expect(() => linuxKeyring.delete()).toThrow("cannot use the Linux keyring: no D-Bus");
    });

    it("has no Linux item without secret-tool", () => {
        vi.stubEnv("PATH", setup().directory);

        expect(linuxKeyring.read()).toBeUndefined();
        expect(() => linuxKeyring.delete()).not.toThrow();
        expect(() => linuxKeyring.write("secret")).toThrow("secret-tool is not installed; install it with sudo apt-get install libsecret-tools");
    });

    describe("the Windows Credential Manager", () => {
        const installModule = (directory: string, source: string) => {
            const path = join(directory, "native", "node_modules", "@napi-rs", "keyring");
            mkdirSync(path, { recursive: true });
            writeFileSync(join(path, "index.js"), source);
        };
        const moduleSource = `
const items = new Map();
exports.Entry = class {
    constructor(service, account) { this.name = service + "/" + account; }
    getSecret() { return items.get(this.name) ?? null; }
    setSecret(secret) { items.set(this.name, [...secret]); }
    deleteCredential() { return items.delete(this.name); }
};`;

        it("keeps the item through the native module", () => {
            const { directory } = setup();
            installModule(directory, moduleSource);
            const keyring = windowsKeyring(directory);

            expect(keyring.read()).toBeUndefined();
            keyring.write("secret é\n");
            expect(keyring.read()).toBe("secret é\n");
            keyring.delete();
            expect(keyring.read()).toBeUndefined();
            expect(() => keyring.delete()).not.toThrow();
        });

        it("reports a failure, and has no item without the module", () => {
            const { directory } = setup();
            const keyring = windowsKeyring(directory);

            expect(keyring.read()).toBeUndefined();
            expect(() => keyring.delete()).not.toThrow();
            expect(() => keyring.write("secret")).toThrow("@napi-rs/keyring is not installed");

            installModule(directory, 'exports.Entry = class { getSecret() { throw new Error("access denied"); } };');
            expect(() => keyring.read()).toThrow("cannot use the Windows Credential Manager: access denied");
        });

        it.skipIf(process.platform === "win32")("installs the module once, and only for a login with --use-keyring", async () => {
            const { directory, env, keyFile, stored } = setup();
            const source = join(directory, "module.js");
            writeFileSync(source, moduleSource);
            const npm = `#!/bin/sh
echo "$@" >> "${directory}/calls"
mkdir -p node_modules/@napi-rs/keyring
cp "${source}" node_modules/@napi-rs/keyring/index.js
`;
            writeFileSync(join(directory, "npm"), npm, { mode: 0o755 });
            vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);
            const keyring = windowsKeyring(directory);
            const login = (...flags: string[]) => {
                const c = cli({ env, keyring, answers: [keyFile, "", "issuer"] });
                return { ...c, code: c.run("auth", "login", ...flags) };
            };

            const fallback = login();
            expect(await fallback.code).toBe(0);
            expect(fallback.stderr()).toContain("@napi-rs/keyring is not installed, which app-store-connect auth login --use-keyring does");
            expect(existsSync(stored)).toBe(true);
            expect(existsSync(join(directory, "calls"))).toBe(false);

            expect(await login("--use-keyring").code).toBe(0);
            expect(await login("--use-keyring").code).toBe(0);
            expect(await login().code).toBe(0);
            expect(existsSync(stored)).toBe(false);
            expect(JSON.parse(keyring.read()!).APP_STORE_CONNECT_KEY_ID).toBe("ABC123");
            expect(readFileSync(join(directory, "calls"), "utf8")).toBe("install --ignore-scripts --no-audit --no-fund --loglevel=error\n");
            expect(JSON.parse(readFileSync(join(directory, "native", "package.json"), "utf8")).dependencies).toEqual({ "@napi-rs/keyring": "2.1.3" });
        });

        it.skipIf(process.platform === "win32")("fails a login with --use-keyring when the module cannot be installed", async () => {
            const { directory, env, keyFile, stored } = setup();
            writeFileSync(join(directory, "npm"), "#!/bin/sh\necho 'no network' >&2\nexit 1\n", { mode: 0o755 });
            vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);
            const c = cli({ env, keyring: windowsKeyring(directory), answers: [keyFile, "", "issuer"] });

            expect(await c.run("auth", "login", "--use-keyring")).toBe(2);
            expect(c.stderr()).toBe("error: cannot use the Windows Credential Manager: no network\n");
            expect(existsSync(stored)).toBe(false);
        });

        it.runIf(process.platform === "win32")("installs and uses the real module", () => {
            const keyring = windowsKeyring(setup().directory);
            keyring.install!();
            const value = JSON.stringify({ ...credentials, accessToken: "x".repeat(500) });

            try {
                keyring.write(value);
                expect(keyring.read()).toBe(value);
            } finally {
                keyring.delete();
            }
            expect(keyring.read()).toBeUndefined();
        }, 2 * MINUTE);
    });

    it("does not store a key that Apple rejects, but does when only its role is refused", async () => {
        const { env, keyFile, stored } = setup();
        const answers = () => [keyFile, "", "issuer"];

        expect(await cli({ env, answers: answers(), replies: [json({ errors: [] }, 401)] }).run("auth", "login")).toBe(1);
        expect(existsSync(stored)).toBe(false);

        expect(await cli({ env, answers: answers(), replies: [json({ errors: [] }, 403)] }).run("auth", "login")).toBe(0);
        expect(existsSync(stored)).toBe(true);
    });

    it("uses the environment instead of the stored key, and never mixes them", async () => {
        const { env, keyFile } = setup();
        const login = cli({ env: { ...env, ...credentials }, answers: [keyFile, "", "issuer"] });
        const list = cli({ env: { ...env, ...credentials } });
        const partial = cli({ env: { ...env, APP_STORE_CONNECT_KEY_ID: "key" } });

        expect(await login.run("auth", "login")).toBe(0);
        expect(await list.run("apps", "list")).toBe(0);
        expect(await partial.run("apps", "list")).toBe(2);

        expect(login.stderr()).toContain("warning: the API key in the environment is used");
        expect(keyIdOf(list.requests[0]!)).toBe("key");
    });

    it.skipIf(process.platform === "win32")("reads a path the way a terminal pastes it", async () => {
        const { directory, env } = setup();
        const keyFile = join(directory, "My key.p8");
        writeFileSync(keyFile, pem);

        for (const answer of [`'${keyFile}'`, `${keyFile.replaceAll(" ", "\\ ")} `]) {
            expect(await cli({ env, answers: [answer, "ABC123", "issuer"] }).run("auth", "login")).toBe(0);
        }
    });

    it.each([
        [["auth", "nope"], [], "unknown command auth nope"],
        [["auth", "login", "extra"], [], "usage: app-store-connect auth login"],
        [["auth", "login"], [""], "Path to the AuthKey_<key id>.p8 file is required"],
        [["auth", "status"], [], "run app-store-connect auth login"],
        [["auth", "status", "--no-use-keyring"], [], "Unknown option '--no-use-keyring'"],
    ])("refuses %j with answers %j", async (argv, answers, message) => {
        const c = cli({ env: setup().env, answers });

        expect(await c.run(...argv)).toBe(2);
        expect(c.stderr()).toContain(message);
        expect(c.requests).toHaveLength(0);
    });
});

describe("responses", () => {
    it("follows every page with --all", async () => {
        const next = "https://api.appstoreconnect.apple.com/v1/builds?cursor=abc&limit=200";
        const c = cli({
            replies: [
                json({ data: [{ id: "1" }], included: [{ id: "a" }], links: { self: "", next } }),
                json({ data: [{ id: "2" }], links: { self: "" } }),
            ],
        });

        expect(await c.run("builds", "list", "--filter-app", "42", "--all")).toBe(0);

        const query = new URL(c.requests[1]!.url).searchParams;
        expect(Object.fromEntries(query)).toEqual({ "filter[app]": "42", limit: "200", cursor: "abc" });
        expect(JSON.parse(c.stdout())).toEqual({ data: [{ id: "1" }, { id: "2" }], included: [{ id: "a" }] });
    });

    it("unpacks a gzipped report", async () => {
        const report = "Provider\tUnits\nAPPLE\t3\n";
        const c = cli({ replies: [new Response(gzipSync(report), { headers: { "content-type": "application/a-gzip" } })] });

        const flags = ["--filter-vendor-number", "8", "--filter-report-type", "SALES", "--filter-report-sub-type", "SUMMARY", "--filter-frequency", "DAILY"];
        expect(await c.run("sales-reports", "list", ...flags)).toBe(0);

        expect(c.requests[0]!.headers.get("accept")).toBe("application/a-gzip");
        expect(c.stdout()).toBe(report);
    });

    it("prints Apple's errors and exits with 1", async () => {
        const c = cli({ replies: [json({ errors: [{ code: "NOT_FOUND", detail: "There is no resource" }] }, 404)] });

        expect(await c.run("apps", "get", "1")).toBe(1);

        expect(c.stderr()).toContain("HTTP 404");
        expect(c.stderr()).toContain("There is no resource");
    });
});

describe("upload", () => {
    const file = join(mkdtempSync(join(tmpdir(), "app-store-connect-cli-")), "shot.png");
    writeFileSync(file, "abcdef");
    const operation = (offset: number, length: number) => ({
        method: "PUT",
        url: `https://upload.example.com/${offset}`,
        offset,
        length,
        requestHeaders: [{ name: "Content-Type", value: "image/png" }],
    });
    const asset = (...uploadOperations: object[]) => JSON.stringify({ data: { type: "appScreenshots", id: "s1", attributes: { uploadOperations } } });

    it("sends each part without credentials and prints the checksum", async () => {
        const c = cli({ stdin: asset(operation(0, 4), operation(4, 2)), replies: [new Response(), new Response()] });

        expect(await c.run("upload", file)).toBe(0);

        expect(await Promise.all(c.requests.map((request) => request.text()))).toEqual(["abcd", "ef"]);
        expect(c.requests[0]!.headers.get("content-type")).toBe("image/png");
        expect(c.requests[0]!.headers.has("authorization")).toBe(false);
        const sourceFileChecksum = createHash("md5").update("abcdef").digest("hex");
        expect(JSON.parse(c.stdout())).toEqual({ type: "appScreenshots", id: "s1", sourceFileChecksum });
    });

    it("sends a part again after a network or server error", async () => {
        skipDelays();
        const c = cli({ stdin: asset(operation(0, 6)), replies: [networkError(), new Response(null, { status: 500 }), new Response()] });

        expect(await c.run("upload", file)).toBe(0);

        expect(await Promise.all(c.requests.map((request) => request.text()))).toEqual(["abcdef", "abcdef", "abcdef"]);
    });

    it("refuses a file of another size", async () => {
        const c = cli({ stdin: asset(operation(0, 4)) });

        expect(await c.run("upload", file)).toBe(1);
        expect(c.requests).toHaveLength(0);
    });
});

describe("usage", () => {
    it.each([
        [["nope"], "unknown group nope"],
        [["apps", "nope"], "unknown command apps nope"],
        [["apps", "get"], "usage: app-store-connect apps get <id> [flags]"],
        [["apps", "list", "--nope"], "Unknown option '--nope'"],
        [["diagnostic-signatures", "list-logs", "s1", "--all"], "Unknown option '--all'"],
        [["apps", "list", "--limit", "ten"], "--limit must be a number"],
        [["app-store-versions", "create", "--platform", "ANDROID"], "--platform must be one of IOS"],
        [["sales-reports", "list"], "--filter-vendor-number is required"],
        [["beta-groups", "add-beta-testers", "g1"], "--id is required"],
    ])("refuses %j", async (argv, message) => {
        const c = cli();

        expect(await c.run(...argv)).toBe(2);
        expect(c.stderr()).toContain(message);
        expect(c.requests).toHaveLength(0);
    });

    it("shows help for every command", async () => {
        for (const [group, commands] of Object.entries(table)) {
            for (const [name, { http }] of Object.entries(commands)) {
                const c = cli();
                expect(await c.run(group, name, "--help")).toBe(0);
                expect(c.stdout()).toContain(http);
            }
        }
    });

    it("reaches every operation of the specification through the client", async () => {
        for (const [group, commands] of Object.entries(table)) {
            for (const [name, command] of Object.entries(commands)) {
                const c = cli({ env: {} });
                const flags = Object.entries(command.flags)
                    .filter(([, flag]) => flag.required && flag.type !== "json")
                    .flatMap(([flag, { type, enum: values }]) => [`--${flag}`, ...(type === "boolean" ? [] : [values?.[0] ?? "1"])]);
                const code = await c.run(group, name, ...command.args.map(() => "ID"), ...flags, "--dry-run");
                expect(c.stderr()).toBe("");
                expect(code).toBe(0);
                const [method, path] = command.http.split(" ") as [string, string];
                expect(c.stdout()).toContain(`${method} https://api.appstoreconnect.apple.com${path.replace(/\{\w+\}/g, "ID")}`);
            }
        }
    });
});
