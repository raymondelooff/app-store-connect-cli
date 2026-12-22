// Forge's generated client, with what App Store Connect needs passed in
// through its `fetch` option: a fresh token per request, retries, Apple's own
// parameter names, and reports as text.
import { gunzipSync } from "node:zlib";
import { type Client, createClient as createForgeClient } from "./api/index.js";
import { withRetries } from "./retry.js";

export interface ClientOptions {
    /** Called for every request, so that a long run never sends an expired token. */
    token: () => string;
    fetch: typeof fetch;
}

const BASE_URL = "https://api.appstoreconnect.apple.com";

// `filter_app__name` back to `filter[app.name]`; see scripts/openapi.mjs.
function restoreParameterNames(url: URL): URL {
    const restored = new URL(url);
    restored.search = "";
    for (const [name, value] of url.searchParams) {
        const [, kind, key] = name.match(/^(exists|fields|filter|limit)_(.+)$/) ?? [];
        restored.searchParams.append(kind && key ? `${kind}[${key.replaceAll("__", ".")}]` : name, value);
    }
    return restored;
}

// The client reads JSON only, so a gzipped report or CSV file becomes a JSON string.
async function textAsJson(response: Response): Promise<Response> {
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || type.includes("json")) return response;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) return response;
    const isGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const text = (isGzip ? gunzipSync(bytes) : bytes).toString("utf8");
    return new Response(JSON.stringify(text), { status: response.status });
}

export function createClient({ token, fetch }: ClientOptions): Client {
    return createForgeClient({
        baseUrl: BASE_URL,
        token: "set per request",
        fetch: async (input, init) => {
            const url = restoreParameterNames(new URL(String(input)));
            const headers = new Headers(init?.headers);
            const send = () => {
                headers.set("authorization", `Bearer ${token()}`);
                return fetch(url, { ...init, headers });
            };
            return textAsJson(await withRetries(send, init?.method === "GET"));
        },
    });
}
