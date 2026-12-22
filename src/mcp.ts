#!/usr/bin/env node
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Auth } from './auth.ts';
import { PACKAGE_ROOT, readConfig, type Config } from './config.ts';
import { EtsyApi } from './etsyApi.ts';
import { log } from './log.ts';
import { createServer } from './server.ts';
import { Shops } from './shops.ts';
import { TokenStore } from './tokenStore.ts';

try {
    // Only the .env next to this package. One from the working directory could belong to any project.
    loadEnvFile(path.join(PACKAGE_ROOT, '.env'));
} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`Cannot read .env: ${(error as Error).message}`);
}

let config: Config;
try {
    config = readConfig(process.env);
} catch (error) {
    log((error as Error).message);
    process.exit(1);
}

const store = new TokenStore(config.tokenDir);
const auth = new Auth(config, store);
const api = new EtsyApi(config, auth);
const shops = new Shops(api, store);

serveStdio(() => createServer({ config, auth, api, shops }));
log('Ready on stdio.');
