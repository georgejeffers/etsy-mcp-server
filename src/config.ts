import { homedir } from 'node:os';
import path from 'node:path';

export const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface Config {
    /** Etsy app keystring. Also the OAuth client_id. */
    apiKey: string | undefined;
    sharedSecret: string | undefined;
    apiBaseUrl: string;
    redirectUri: string;
    listenHost: string;
    listenPort: number;
    tokenDir: string;
    imageDir: string;
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
    // Clients often pass optional settings as empty strings, so `||` rather than `??`.
    const listenHost = env.ETSY_MCP_HOST || 'localhost';
    const explicitPort = env.ETSY_MCP_OAUTH_PORT ? parsePort(env.ETSY_MCP_OAUTH_PORT) : undefined;

    let redirectUri: string;
    let listenPort: number;
    if (env.ETSY_MCP_REDIRECT_URI) {
        redirectUri = env.ETSY_MCP_REDIRECT_URI;
        const url = parseUrl('ETSY_MCP_REDIRECT_URI', redirectUri);
        // Behind an https tunnel the public port says nothing about the local one.
        const redirectPort = url.protocol === 'http:' ? Number(url.port || 80) : undefined;
        if (explicitPort && redirectPort && explicitPort !== redirectPort) {
            throw new Error(
                `ETSY_MCP_REDIRECT_URI uses port ${redirectPort} but ETSY_MCP_OAUTH_PORT is ${explicitPort}. Set only one of them, or make them match.`
            );
        }
        listenPort = explicitPort ?? redirectPort ?? 3003;
    } else {
        listenPort = explicitPort ?? 3003;
        // A bind address such as 0.0.0.0 is not something a browser can be sent to.
        redirectUri = `http://${LOOPBACK.has(listenHost) ? hostForUrl(listenHost) : 'localhost'}:${listenPort}/oauth/callback`;
    }

    const apiBaseUrl = env.ETSY_MCP_API_BASE_URL || 'https://api.etsy.com/v3';
    parseUrl('ETSY_MCP_API_BASE_URL', apiBaseUrl);

    return {
        apiKey: env.ETSY_API_KEY || undefined,
        sharedSecret: env.ETSY_CLIENT_SECRET || undefined,
        apiBaseUrl: apiBaseUrl.replace(/\/+$/, ''),
        redirectUri,
        listenHost,
        listenPort,
        tokenDir: env.ETSY_MCP_TOKEN_PATH || path.join(homedir(), '.etsy-mcp'),
        imageDir: env.ETSY_IMAGE_SOURCE_DIR || path.join(PACKAGE_ROOT, 'public', 'uploads', 'listing_images')
    };
}

export function requireCredentials(config: Config): { apiKey: string; sharedSecret: string } {
    const { apiKey, sharedSecret } = config;
    if (!apiKey || !sharedSecret) {
        throw new Error(
            'This server has no Etsy app credentials. The user must set ETSY_API_KEY (the keystring) and ETSY_CLIENT_SECRET (the shared secret) from https://www.etsy.com/developers/your-apps in the MCP client configuration, then restart the server.'
        );
    }
    return { apiKey, sharedSecret };
}

function parsePort(value: string): number {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`ETSY_MCP_OAUTH_PORT must be a port number from 1 to 65535, not "${value}".`);
    }
    return port;
}

/** Tokens and credentials travel to these URLs, so plain http is only accepted on this machine. */
function parseUrl(name: string, value: string): URL {
    const url = URL.parse(value);
    if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) {
        throw new Error(`${name} must be an https URL, or an http URL on localhost. Got "${value}".`);
    }
    return url;
}

function hostForUrl(host: string): string {
    return host === '::1' ? '[::1]' : host;
}
