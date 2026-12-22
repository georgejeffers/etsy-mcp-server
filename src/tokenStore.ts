import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { log } from './log.ts';

const HEARTBEAT_MS = 1000;
const STALE_AFTER_MS = 5000;
const POLL_MS = 50;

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
 * clients may each run a copy of this server. Every change must happen inside `exclusively`, starting from a fresh load,
 * so that one copy never overwrites what another just saved. If the disk cannot be written, the sign-in lives in memory instead.
 */
export class TokenStore {
    readonly #file: string;
    #memory: Tokens | undefined;

    constructor(dir: string) {
        this.#file = path.join(dir, 'tokens.json');
    }

    load(): Tokens | undefined {
        if (this.#memory) return this.#memory;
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
            this.#memory = tokens;
            log(`Cannot save the Etsy sign-in, so it will be lost when this server stops: ${(error as Error).message}`);
        }
    }

    /**
     * Runs `work` while no other copy of this server can. The lock is a file whose modification time the holder keeps
     * renewing. A copy that was killed stops renewing it, and the lock is then taken over.
     */
    async exclusively<T>(work: () => Promise<T>): Promise<T> {
        const lock = `${this.#file}.lock`;
        const owner = randomUUID();
        if (!(await acquire(lock, owner))) return work();

        const heartbeat = setInterval(() => {
            if (ownerOf(lock) === owner) touch(lock);
        }, HEARTBEAT_MS);
        try {
            return await work();
        } finally {
            clearInterval(heartbeat);
            if (ownerOf(lock) === owner) rmSync(lock, { force: true });
        }
    }
}

/** Returns false when the folder cannot hold a lock. Nothing can be saved there either, so there is nothing to protect. */
async function acquire(lock: string, owner: string): Promise<boolean> {
    try {
        mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    } catch (error) {
        return cannotLock(error);
    }
    let seen: { mark: string; since: number } | undefined;
    for (;;) {
        try {
            writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return cannotLock(error);
        }
        // Measured by how long this process has watched the file stand still, so clocks need not agree and sleep does no harm.
        const mark = markOf(lock);
        if (mark !== seen?.mark) seen = { mark, since: performance.now() };
        else if (performance.now() - seen.since > STALE_AFTER_MS) {
            log('Taking over the sign-in lock of a copy of this server that stopped.');
            try {
                takeAway(lock, mark, owner);
            } catch (error) {
                // ENOENT means that another waiting copy was quicker.
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return cannotLock(error);
            }
            seen = undefined;
            continue;
        }
        await sleep(POLL_MS);
    }
}

/** Renames rather than deletes, because another waiting copy may have replaced the abandoned lock with its own in between. */
function takeAway(lock: string, mark: string, owner: string): void {
    if (markOf(lock) !== mark) return;
    const aside = `${lock}.${owner}`;
    renameSync(lock, aside);
    if (markOf(aside) === mark) rmSync(aside, { force: true });
    else renameSync(aside, lock);
}

function cannotLock(error: unknown): false {
    log(`Cannot lock the saved Etsy sign-in: ${(error as Error).message}`);
    return false;
}

function markOf(lock: string): string {
    try {
        return `${readFileSync(lock, 'utf8')} ${statSync(lock).mtimeMs}`;
    } catch {
        return 'gone';
    }
}

function ownerOf(lock: string): string | undefined {
    try {
        return readFileSync(lock, 'utf8');
    } catch {
        return undefined;
    }
}

function touch(lock: string): void {
    try {
        utimesSync(lock, new Date(), new Date());
    } catch {
        // Taken over by another copy. The tokens are checked again before they are saved.
    }
}
