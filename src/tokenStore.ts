import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from './log.ts';

export interface Tokens {
    access_token: string;
    refresh_token?: string;
    /** Milliseconds since the epoch. */
    expires_at?: number;
    shop_id?: number;
    shop_name?: string;
}

/**
 * Keeps the sign-in in tokens.json so it survives restarts. The file is re-read on every load because several MCP
 * clients may each run a copy of this server. If the disk cannot be written, the sign-in lives in memory instead.
 */
export class TokenStore {
    readonly #file: string;
    #memory: { tokens: Tokens | undefined } | undefined;

    constructor(dir: string) {
        this.#file = path.join(dir, 'tokens.json');
    }

    load(): Tokens | undefined {
        if (this.#memory) return this.#memory.tokens;
        let text: string;
        try {
            text = readFileSync(this.#file, 'utf8');
        } catch (error) {
            const { code, message } = error as NodeJS.ErrnoException;
            if (code !== 'ENOENT') log(`Cannot read ${this.#file}: ${message}`);
            return undefined;
        }
        try {
            const tokens = JSON.parse(text) as Tokens | null;
            if (typeof tokens?.access_token === 'string') return tokens;
        } catch {
            // Reported below. The parse error could quote part of a token.
        }
        log(`Ignoring ${this.#file}: it is not a valid token file.`);
        return undefined;
    }

    save(tokens: Tokens): void {
        const temporary = `${this.#file}.${process.pid}.tmp`;
        try {
            mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
            writeFileSync(temporary, JSON.stringify(tokens, null, 2), { mode: 0o600 });
            renameSync(temporary, this.#file);
            this.#memory = undefined;
        } catch (error) {
            this.#memory = { tokens };
            log(`Cannot save the Etsy sign-in, so it will be lost when this server stops: ${(error as Error).message}`);
        }
    }

    clear(): void {
        try {
            rmSync(this.#file, { force: true });
            this.#memory = undefined;
        } catch {
            this.#memory = { tokens: undefined };
        }
    }
}
