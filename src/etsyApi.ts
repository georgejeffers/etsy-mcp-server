import { setTimeout as sleep } from 'node:timers/promises';
import type { Auth } from './auth.ts';
import { requireCredentials, type Config } from './config.ts';

const MAX_ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 10;

export class EtsyError extends Error {
    readonly status: number | undefined;

    constructor(message: string, status?: number) {
        super(message);
        this.status = status;
    }
}

export type FormFields = Record<string, string | number | boolean | readonly string[] | undefined>;

/** A thin client for the Etsy Open API v3. */
export class EtsyApi {
    readonly #config: Config;
    readonly #auth: Auth;

    constructor(config: Config, auth: Auth) {
        this.#config = config;
        this.#auth = auth;
    }

    get(path: string, query: Record<string, string | number> = {}): Promise<unknown> {
        const search = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) search.set(key, String(value));
        return this.#request('GET', search.size > 0 ? `${path}?${search}` : path);
    }

    /** For endpoints that need the app key but no signed-in seller. */
    getPublic(path: string): Promise<unknown> {
        return this.#request('GET', path, { signedIn: false });
    }

    /** `ifUnclear` tells the model how to find out whether a write that got no answer went through. */
    postForm(path: string, fields: FormFields, ifUnclear: string): Promise<unknown> {
        const body = new URLSearchParams();
        for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) body.set(key, String(value));
        }
        return this.#request('POST', path, { body, ifUnclear });
    }

    postMultipart(path: string, body: FormData, ifUnclear: string): Promise<unknown> {
        return this.#request('POST', path, { body, ifUnclear, timeoutMs: 120_000 });
    }

    async #request(
        method: 'GET' | 'POST',
        path: string,
        options: { body?: URLSearchParams | FormData; ifUnclear?: string; signedIn?: boolean; timeoutMs?: number } = {}
    ): Promise<unknown> {
        const { apiKey, sharedSecret } = requireCredentials(this.#config);
        const { body, ifUnclear = '', signedIn = true, timeoutMs = 30_000 } = options;
        let token = signedIn ? await this.#auth.accessToken() : undefined;
        let refreshed = false;

        for (let attempt = 1; ; attempt++) {
            let response: Response;
            let text: string;
            try {
                response = await fetch(`${this.#config.apiBaseUrl}/application${path}`, {
                    method,
                    headers: { 'x-api-key': `${apiKey}:${sharedSecret}`, ...(token && { authorization: `Bearer ${token}` }) },
                    body,
                    // A redirect would carry the x-api-key header to another host.
                    redirect: 'error',
                    signal: AbortSignal.timeout(timeoutMs)
                });
                text = await response.text();
            } catch (error) {
                if (method === 'GET' && attempt < MAX_ATTEMPTS) {
                    await sleep(attempt * 500);
                    continue;
                }
                const reason = (error as Error).name === 'TimeoutError' ? 'Etsy did not answer in time.' : 'Could not reach Etsy.';
                throw new EtsyError(method === 'GET' ? `${reason} Try again shortly.` : `${reason} ${ifUnclear}`);
            }

            if (response.ok) {
                try {
                    return JSON.parse(text);
                } catch {
                    throw new EtsyError(`Etsy sent a reply that is not JSON (HTTP ${response.status}). ${ifUnclear}`.trim(), response.status);
                }
            }

            if (response.status === 401 && token && !refreshed) {
                refreshed = true;
                token = await this.#auth.refresh(token);
                continue;
            }

            // Etsy rejects a rate-limited request without acting on it, so a write is safe to repeat. After a 5xx it is not.
            const mayRetry = response.status === 429 || (response.status >= 500 && method === 'GET');
            const waitSeconds = Number(response.headers.get('retry-after')) || attempt;
            if (mayRetry && attempt < MAX_ATTEMPTS && waitSeconds <= MAX_WAIT_SECONDS) {
                await sleep(waitSeconds * 1000);
                continue;
            }
            throw new EtsyError(describeFailure(response.status, text, waitSeconds, ifUnclear), response.status);
        }
    }
}

function describeFailure(status: number, text: string, waitSeconds: number, ifUnclear: string): string {
    let detail = '';
    try {
        const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
        detail = [body.error, body.error_description].filter(part => typeof part === 'string').join(': ').slice(0, 500);
    } catch {
        // An HTML error page helps nobody.
    }
    const said = `Etsy returned HTTP ${status}${detail ? `: ${detail}` : ''}.`;
    if (status === 401) {
        // An expired sign-in never gets here: it was refreshed first, or the refresh failed with its own message.
        return `${said} The likely cause is a wrong app credential: the user must check that ETSY_API_KEY is the keystring and ETSY_CLIENT_SECRET is the shared secret from https://www.etsy.com/developers/your-apps, then restart the server. Signing in again will not help.`;
    }
    if (status === 403) {
        return `${said} The Etsy app or the signed-in account may not do this. Check that the shop belongs to the signed-in seller and that every requested permission was approved. Calling authenticate again asks for them again. If every call fails like this, check ETSY_API_KEY and ETSY_CLIENT_SECRET instead.`;
    }
    if (status === 429) return `${said} The Etsy app has reached its rate limit. Try again in about ${waitSeconds} seconds.`;
    if (status >= 500) return `${said} The problem is on Etsy's side. ${ifUnclear || 'Try again shortly.'}`;
    return said;
}
