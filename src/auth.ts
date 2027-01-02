// App Store Connect authenticates with a short-lived JWT, signed with the
// private key of an API key. The three parts of the key come from the
// environment, or from what `auth login` stored.
import { createPrivateKey, sign, type KeyObject } from "node:crypto";

export type Env = Record<string, string | undefined>;

export const CREDENTIALS = {
    APP_STORE_CONNECT_ISSUER_ID: "Issuer ID of the API key",
    APP_STORE_CONNECT_KEY_ID: "Key ID of the API key",
    APP_STORE_CONNECT_PRIVATE_KEY: "Contents of the AuthKey_<key id>.p8 file",
} as const;

export type Credentials = Record<keyof typeof CREDENTIALS, string>;

const LIFETIME_SECONDS = 10 * 60;
// Keeps a clock that runs ahead from issuing a token in the future, and a
// clock that runs behind from sending an expired one.
const CLOCK_SKEW_SECONDS = 60;

export class CredentialsError extends Error {}

// Secret stores often flatten a PEM file to one line, or escape its newlines,
// so only the base64 between the PEM markers is read.
function readPrivateKey(pem: string): KeyObject {
    const base64 = pem.replace(/-----[^-]+-----|\\n|\s/g, "");
    try {
        return createPrivateKey({ key: Buffer.from(base64, "base64"), format: "der", type: "pkcs8" });
    } catch {
        throw new CredentialsError("the private key is not the contents of a .p8 file");
    }
}

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export function createToken(env: Env, now = Date.now()): string {
    const missing = Object.keys(CREDENTIALS).filter((name) => !env[name]);
    if (missing.length > 0) throw new CredentialsError(`set ${missing.join(", ")} in the environment`);

    const seconds = Math.floor(now / 1000);
    const header = encode({ alg: "ES256", kid: env.APP_STORE_CONNECT_KEY_ID, typ: "JWT" });
    const payload = encode({
        iss: env.APP_STORE_CONNECT_ISSUER_ID,
        iat: seconds - CLOCK_SKEW_SECONDS,
        exp: seconds + LIFETIME_SECONDS,
        aud: "appstoreconnect-v1",
    });
    const key = readPrivateKey(env.APP_STORE_CONNECT_PRIVATE_KEY!);
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key, dsaEncoding: "ieee-p1363" });
    return `${header}.${payload}.${signature.toString("base64url")}`;
}

/** Whether a token of `createToken` can still be sent. One from the future was issued while the clock was wrong. */
export function isCurrentToken(token: string, now = Date.now()): boolean {
    const payload = token.split(".")[1]!;
    const { iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const seconds = now / 1000;
    return iat <= seconds && seconds < exp - CLOCK_SKEW_SECONDS;
}
