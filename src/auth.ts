import { createHash, randomBytes } from 'node:crypto';
import { requireCredentials, type Config } from './config.ts';
import { log } from './log.ts';
import type { Tokens, TokenStore } from './tokenStore.ts';

const SCOPES = 'listings_r listings_w shops_r shops_w';
export const SIGN_IN_TTL_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;

export const SIGN_IN_FIRST = 'Call the authenticate tool and give the user the link it returns.';

/** One link given to the user, and what became of it. */
export interface SignIn {
    readonly verifier: string;
    readonly expiresAt: number;
    result?: { approved: boolean; message: string };
}

/** Etsy's OAuth 2.0 authorization code flow with PKCE, and the access token it leads to. */
export class Auth {
    readonly #config: Config;
    readonly #store: TokenStore;
    readonly #pending = new Map<string, SignIn>();
    #latest: SignIn | undefined;
    #refreshing: Promise<string> | undefined;

    constructor(config: Config, store: TokenStore) {
        this.#config = config;
        this.#store = store;
    }

    /** Issues a link for the user to open. `state` identifies it. */
    beginSignIn(): { url: string; state: string } {
        const { apiKey } = requireCredentials(this.#config);
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        this.#latest = { verifier, expiresAt: Date.now() + SIGN_IN_TTL_MS };
        this.#pending.set(state, this.#latest);

        const url = new URL('https://www.etsy.com/oauth/connect');
        url.search = new URLSearchParams({
            response_type: 'code',
            client_id: apiKey,
            redirect_uri: this.#config.redirectUri,
            scope: SCOPES,
            state,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256'
        }).toString();
        return { url: url.href, state };
    }

    /** Returns the sign-in for a state this server issued. Each state works once. */
    takePending(state: string): SignIn | undefined {
        this.#dropExpired();
        const signIn = this.#pending.get(state);
        this.#pending.delete(state);
        return signIn;
    }

    hasPending(): boolean {
        this.#dropExpired();
        return this.#pending.size > 0;
    }

    /** What happened to the most recent sign-in of this session. */
    latestSignIn(): { approved: boolean; message: string } | undefined {
        if (!this.#latest) return undefined;
        const { result, expiresAt } = this.#latest;
        if (result) return result;
        return expiresAt > Date.now()
            ? { approved: false, message: 'The latest sign-in is not finished: the user has not completed it in the browser yet.' }
            : { approved: false, message: 'The latest sign-in was never completed and its link has expired.' };
    }

    /** An older link that fails does not hide the state of a newer one, but one that succeeds changes who is signed in. */
    recordResult(signIn: SignIn, approved: boolean, message: string): void {
        signIn.result = { approved, message };
        if (approved) this.#latest = signIn;
    }

    #dropExpired(): void {
        for (const [state, { expiresAt }] of this.#pending) {
            if (expiresAt <= Date.now()) this.#pending.delete(state);
        }
    }

    async finishSignIn(code: string, { verifier }: SignIn): Promise<void> {
        const { apiKey } = requireCredentials(this.#config);
        const granted = await this.#requestTokens({
            grant_type: 'authorization_code',
            client_id: apiKey,
            redirect_uri: this.#config.redirectUri,
            code,
            code_verifier: verifier
        });
        // No default shop is carried over: this may be a different Etsy account.
        await this.#store.exclusively(async () => this.#store.save(granted));
        log('Signed in to Etsy.');
    }

    async accessToken(): Promise<string> {
        const tokens = this.#store.load();
        if (!tokens) throw new Error(`Not signed in to Etsy. ${SIGN_IN_FIRST}`);
        return isFresh(tokens) ? tokens.access_token : this.refresh(tokens.access_token);
    }

    /** Replaces an expired or rejected access token. Concurrent callers share one refresh, because Etsy issues a new refresh token each time. */
    refresh(rejectedToken: string): Promise<string> {
        this.#refreshing ??= this.#refresh(rejectedToken).finally(() => {
            this.#refreshing = undefined;
        });
        return this.#refreshing;
    }

    async #refresh(rejectedToken: string): Promise<string> {
        const { apiKey } = requireCredentials(this.#config);
        return this.#store.exclusively(async () => {
            // Another copy of this server may have refreshed while this one waited its turn.
            const before = this.#store.load();
            if (before && before.access_token !== rejectedToken && isFresh(before)) return before.access_token;
            if (!before?.refresh_token) throw new Error(`The Etsy sign-in has expired. ${SIGN_IN_FIRST}`);

            let granted: Tokens;
            try {
                granted = await this.#requestTokens({ grant_type: 'refresh_token', client_id: apiKey, refresh_token: before.refresh_token });
            } catch (error) {
                // The saved sign-in is never deleted here. A dead one does no harm, and it may have been replaced meanwhile.
                if (error instanceof OAuthError && error.code === 'invalid_grant') {
                    throw new Error(`The Etsy sign-in has expired or was revoked. ${SIGN_IN_FIRST}`);
                }
                throw new Error(`${(error as Error).message} The saved sign-in was kept, so try again shortly.`);
            }

            // Only differs if this process was suspended for so long that another copy took over the lock.
            const now = this.#store.load();
            if (now && now.refresh_token !== before.refresh_token) return now.access_token;
            this.#store.save({ ...before, ...granted, refresh_token: granted.refresh_token ?? before.refresh_token });
            return granted.access_token;
        });
    }

    async #requestTokens(params: Record<string, string>): Promise<Tokens> {
        let status: number;
        let body: Record<string, unknown>;
        try {
            const response = await fetch(`${this.#config.apiBaseUrl}/public/oauth/token`, {
                method: 'POST',
                body: new URLSearchParams(params),
                redirect: 'error',
                signal: AbortSignal.timeout(30_000)
            });
            status = response.status;
            body = ((await response.json().catch(() => null)) as Record<string, unknown> | null) ?? {};
        } catch {
            throw new Error("Could not reach Etsy's sign-in service.");
        }
        if (status !== 200 || typeof body.access_token !== 'string') {
            throw new OAuthError(status, typeof body.error === 'string' ? body.error : undefined);
        }
        return {
            access_token: body.access_token,
            refresh_token: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
            expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000
        };
    }
}

class OAuthError extends Error {
    readonly code: string | undefined;

    constructor(status: number, code: string | undefined) {
        super(`Etsy's sign-in service refused the request (HTTP ${status}${code ? `, ${code.slice(0, 80)}` : ''}).`);
        this.code = code;
    }
}

/** Etsy starts every access token with the numeric ID of the user who granted it. */
export function accountOf(tokens: Tokens): number {
    return Number(tokens.access_token.split('.')[0]);
}

function isFresh(tokens: Tokens): boolean {
    return (tokens.expires_at ?? 0) > Date.now() + EXPIRY_MARGIN_MS;
}
