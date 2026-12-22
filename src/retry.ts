// Retries for every request the CLI sends, to Apple's API and to upload URLs.
const MAX_RETRIES = 2;
const TRANSIENT_STATUSES = [408, 500, 502, 503, 504];

function delay(response: Response | undefined, attempt: number): number {
    const seconds = Number(response?.headers.get("retry-after"));
    return Math.min(seconds > 0 ? seconds : 2 ** attempt, 60) * 1000;
}

/**
 * Calls `send` again after a failure that can pass. A rate-limited request was
 * not processed, so it is always safe to repeat. After a server or network
 * error that is unknown, so only a replayable request is.
 */
export async function withRetries(send: () => Promise<Response>, isReplayable: boolean): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const isLast = attempt === MAX_RETRIES;
        let response: Response | undefined;
        try {
            response = await send();
            const isTransient = response.status === 429 || (isReplayable && TRANSIENT_STATUSES.includes(response.status));
            if (isLast || !isTransient) return response;
            await response.body?.cancel();
        } catch (error) {
            // fetch rejects with a TypeError when the network fails.
            if (isLast || !isReplayable || !(error instanceof TypeError)) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delay(response, attempt)));
    }
}
