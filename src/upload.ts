// Uploads a file to the URLs Apple hands out when an asset is created
// (`uploadOperations`). They are signed, so no credentials are sent.
import { createHash } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { pipeline } from "node:stream/promises";
import { withRetries } from "./retry.js";

interface UploadOperation {
    method: string;
    url: string;
    offset: number;
    length: number;
    requestHeaders: { name: string; value: string }[];
}

interface Asset {
    data?: { type: string; id: string; attributes?: { uploadOperations?: UploadOperation[] | null } };
}

async function checksum(path: string): Promise<string> {
    const hash = createHash("md5");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex");
}

/**
 * Uploads every part and returns what the asset's `update` command needs. The
 * file is read as it is sent, so its size is not limited by memory.
 */
export async function upload(path: string, asset: Asset, fetchFn: typeof fetch) {
    const operations = asset.data?.attributes?.uploadOperations;
    if (!asset.data || !operations?.length) throw new Error("the asset has no uploadOperations");
    const file = await openAsBlob(path);
    const size = operations.reduce((sum, { length }) => sum + length, 0);
    if (size !== file.size) throw new Error(`the asset was created for ${size} bytes, the file has ${file.size}`);

    for (const { method, url, offset, length, requestHeaders } of operations) {
        const headers = requestHeaders.map(({ name, value }): [string, string] => [name, value]);
        const body = file.slice(offset, offset + length);
        const response = await withRetries(() => fetchFn(url, { method, headers, body }), true);
        if (!response.ok) throw new Error(`upload of bytes ${offset}-${offset + length} failed: HTTP ${response.status}`);
    }
    return { type: asset.data.type, id: asset.data.id, sourceFileChecksum: await checksum(path) };
}
