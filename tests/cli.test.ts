// Runs command lines against a mock fetch: the request each one sends, and
// what is printed for the response.
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { table } from "../src/cli/table.js";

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

function cli({ replies = [json({ data: [] })] as (Response | Error)[], env = credentials as Record<string, string>, stdin = "" } = {}) {
    const requests: Request[] = [];
    let stdout = "";
    let stderr = "";
    const io = {
        stdout: (text: string) => void (stdout += text),
        stderr: (text: string) => void (stderr += text),
        stdin: () => stdin,
        env,
        fetch: (async (input, init) => {
            requests.push(new Request(input, init));
            const reply = replies.shift();
            if (!reply) throw new Error("unexpected request");
            if (reply instanceof Error) throw reply;
            return reply;
        }) as typeof fetch,
    };
    return { run: (...argv: string[]) => run(argv, io), requests, stdout: () => stdout, stderr: () => stderr };
}

const skipDelays = () => vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void) => setImmediate(done)) as never);

afterEach(() => void vi.restoreAllMocks());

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
