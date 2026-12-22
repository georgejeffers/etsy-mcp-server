import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Writes to stderr, because stdout carries the MCP protocol. Also appends to a file when
 * ETSY_MCP_LOG_PATH names a directory. Never pass tokens, authorization codes or secrets.
 */
export function log(message: string): void {
    const line = `[etsy-mcp-server] ${message}\n`;
    process.stderr.write(line);

    const dir = process.env.ETSY_MCP_LOG_PATH;
    if (!dir) return;
    try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(path.join(dir, 'etsy-mcp-server.log'), `${new Date().toISOString()} ${line}`, { mode: 0o600 });
    } catch (error) {
        process.stderr.write(`[etsy-mcp-server] Cannot write the log file: ${(error as Error).message}\n`);
    }
}
