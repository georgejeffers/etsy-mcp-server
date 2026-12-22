import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { Config } from './config.ts';
import { log } from './log.ts';

interface Handlers {
    takePending(state: string): string | undefined;
    /** Completes the sign-in and returns the sentence to show in the browser. */
    complete(code: string, verifier: string): Promise<string>;
}

/** Receives the browser redirect from Etsy. It only listens while a sign-in is waiting. */
export class CallbackServer {
    readonly #config: Config;
    readonly #handlers: Handlers;
    #listening: Promise<Server[]> | undefined;
    #closeTimer: NodeJS.Timeout | undefined;

    constructor(config: Config, handlers: Handlers) {
        this.#config = config;
        this.#handlers = handlers;
    }

    async open(forMs: number): Promise<void> {
        this.#listening ??= this.#listen();
        try {
            await this.#listening;
        } catch (error) {
            this.#listening = undefined;
            throw error;
        }
        clearTimeout(this.#closeTimer);
        this.#closeTimer = setTimeout(() => this.#close(), forMs).unref();
    }

    #close(): void {
        clearTimeout(this.#closeTimer);
        void this.#listening?.then(servers => servers.forEach(server => server.close()));
        this.#listening = undefined;
    }

    async #listen(): Promise<Server[]> {
        const { listenHost, listenPort } = this.#config;
        const handler = this.#handler();
        if (listenHost !== 'localhost') return [await listen(handler, listenPort, listenHost)];

        // A browser may resolve localhost to either address. Holding both also keeps the code from reaching another program.
        const ipv4 = await listen(handler, listenPort, '127.0.0.1');
        try {
            return [ipv4, await listen(handler, listenPort, '::1')];
        } catch (error) {
            if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')) return [ipv4];
            ipv4.close();
            throw error;
        }
    }

    #handler(): RequestListener {
        const callbackPath = new URL(this.#config.redirectUri).pathname;

        return async (request, response) => {
            const reply = (status: number, title: string, message: string) => {
                response
                    .writeHead(status, {
                        'content-type': 'text/html; charset=utf-8',
                        'content-security-policy': "default-src 'none'",
                        'cache-control': 'no-store',
                        'referrer-policy': 'no-referrer',
                        connection: 'close'
                    })
                    .end(`<!doctype html><title>${escapeHtml(title)}</title><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
            };

            const url = URL.parse(request.url ?? '', 'http://localhost');
            if (request.method !== 'GET' || url?.pathname !== callbackPath) {
                return reply(404, 'Not found', 'Nothing here.');
            }
            const verifier = this.#handlers.takePending(url.searchParams.get('state') ?? '');
            if (!verifier) {
                return reply(400, 'Sign-in failed', 'This sign-in link has expired or was already used. Ask your assistant for a new one.');
            }
            const code = url.searchParams.get('code');
            if (!code) {
                const reason = url.searchParams.get('error') ?? 'no authorization code was sent';
                return reply(400, 'Sign-in failed', `Etsy did not grant access: ${reason.slice(0, 80)}. Ask your assistant for a new link to try again.`);
            }
            try {
                const message = await this.#handlers.complete(code, verifier);
                reply(200, 'Connected to Etsy', `${message} You can close this window.`);
                this.#close();
            } catch (error) {
                log(`Sign-in failed: ${(error as Error).message}`);
                reply(502, 'Sign-in failed', `${(error as Error).message} Ask your assistant for a new link to try again.`);
            }
        };
    }
}

async function listen(handler: RequestListener, port: number, host: string): Promise<Server> {
    const server = createServer(handler);
    // The MCP connection on stdin decides how long the process lives, not this listener.
    server.unref();
    server.listen(port, host);
    try {
        await once(server, 'listening');
    } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (failure.code === 'EADDRINUSE') {
            failure.message = `Cannot start the sign-in: port ${port} is already in use, possibly by another copy of this server that is waiting for a sign-in. Close that program, or set ETSY_MCP_OAUTH_PORT to a free port and register the matching redirect URI on the Etsy app.`;
        }
        throw failure;
    }
    return server;
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}
