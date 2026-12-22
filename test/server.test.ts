/** Runs the built server over stdio with the real MCP client, against the Etsy stub. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { KEYSTRING, OTHER_SHOP_ID, OTHER_USER, SHARED_SECRET, SHOP_ID, SHOP_NAME, startEtsyStub } from './etsyStub.ts';

const SERVER = path.resolve(import.meta.dirname, '../dist/mcp.js');
const ALL_SCOPES = ['listings_r', 'listings_w', 'shops_r', 'shops_w'];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const MUG = {
    title: 'Stoneware mug, 350 ml',
    description: 'Wheel-thrown & glazed.\nHolds 350 ml.',
    price: 25.99,
    quantity: 4,
    who_made: 'i_did',
    when_made: 'made_to_order',
    taxonomy_id: 1062,
    type: 'physical',
    shipping_profile_id: 700,
    readiness_state_id: 800
};
const SHIPPING = {
    title: 'EU',
    origin_country_iso: 'gb',
    origin_postal_code: 'N1 1AA',
    destination_region: 'eu',
    primary_cost: 7.5,
    secondary_cost: 0,
    min_delivery_days: 4,
    max_delivery_days: 9
};

let nextPort = 3100;

async function setUp(
    t: TestContext,
    { signedIn = true, expired = false, env = {}, era = '2025' as '2025' | '2026' }: { signedIn?: boolean; expired?: boolean; env?: Record<string, string>; era?: '2025' | '2026' } = {}
) {
    const stub = await startEtsyStub();
    t.after(() => stub.close());
    const home = mkdtempSync(path.join(tmpdir(), 'etsy-mcp-test-'));
    const images = path.join(home, 'images');
    mkdirSync(images);
    writeFileSync(path.join(images, 'mug.png'), PNG);
    const tokenFile = path.join(home, 'tokens', 'tokens.json');
    if (signedIn) {
        mkdirSync(path.dirname(tokenFile));
        const { access_token, refresh_token } = stub.issueTokens(ALL_SCOPES);
        writeFileSync(tokenFile, JSON.stringify({ access_token, refresh_token, expires_at: Date.now() + (expired ? -1000 : 3_600_000) }));
    }
    const port = nextPort++;
    const serverEnv = {
        PATH: process.env.PATH!,
        ETSY_API_KEY: KEYSTRING,
        ETSY_CLIENT_SECRET: SHARED_SECRET,
        ETSY_MCP_API_BASE_URL: stub.url,
        ETSY_MCP_TOKEN_PATH: path.dirname(tokenFile),
        ETSY_IMAGE_SOURCE_DIR: images,
        ETSY_MCP_OAUTH_PORT: String(port),
        ...env
    };

    const connect = async () => {
        const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: serverEnv, stderr: 'pipe', cwd: home });
        let stderr = '';
        transport.stderr!.on('data', chunk => (stderr += chunk));
        const client = new Client({ name: 'test', version: '1.0.0' }, era === '2026' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {});
        // Anything on stdout that is not a protocol message ends up here.
        const strayOutput: unknown[] = [];
        client.onerror = error => strayOutput.push(error);
        await client.connect(transport);
        t.after(async () => {
            await client.close();
            assert.deepEqual(strayOutput, [], 'stdout carried something other than protocol messages');
        });
        const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult;
        return {
            client,
            stderr: () => stderr,
            pid: () => transport.pid!,
            call,
            /** Calls a tool that must succeed and returns its structured result. */
            ok: async (name: string, args?: Record<string, unknown>) => {
                const result = await call(name, args);
                assert.ok(!result.isError, textOf(result));
                return result.structuredContent as any;
            },
            /** Calls a tool that must fail and returns the message the model sees. */
            fails: async (name: string, args?: Record<string, unknown>) => {
                const result = await call(name, args);
                assert.equal(result.isError, true, `${name} should have failed, but returned ${textOf(result)}`);
                return textOf(result);
            }
        };
    };
    return { stub, home, images, tokenFile, port, serverEnv, connect, ...(await connect()) };
}

function textOf(result: CallToolResult): string {
    return result.content.map(block => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n');
}

function signInLink(result: CallToolResult): string {
    return textOf(result).match(/https:\/\/www\.etsy\.com\/\S+/)![0];
}

function expire(tokenFile: string): void {
    writeFileSync(tokenFile, JSON.stringify({ ...JSON.parse(readFileSync(tokenFile, 'utf8')), expires_at: 0 }));
}

const isRoot = process.getuid?.() === 0;

for (const era of ['2025', '2026'] as const) {
    test(`protocol ${era}: every tool is listed and works, and bad input and Etsy failures are tool errors`, async t => {
        const { client, stub, ok, fails, call } = await setUp(t, { era });
        assert.equal(client.getProtocolEra(), era === '2026' ? 'modern' : 'legacy');

        const { tools } = await client.listTools();
        assert.deepEqual(
            tools.map(tool => tool.name),
            [
                'authenticate',
                'get_default_shop',
                'set_default_shop',
                'get_shop_details',
                'get_listings',
                'get_listing',
                'search_categories',
                'list_shop_shipping_profiles',
                'get_listing_options',
                'create_listing',
                'upload_listing_image',
                'create_shop_shipping_profile',
                'create_processing_profile'
            ]
        );
        for (const tool of tools) {
            assert.ok(tool.title && tool.description && tool.annotations, tool.name);
            assert.notEqual(tool.annotations.destructiveHint, true, tool.name);
        }

        assert.match(textOf(await call('authenticate')), /Nobody is signed in by this call alone/);
        assert.match(textOf(await call('get_default_shop')), /No default shop is saved/);
        assert.deepEqual(await ok('set_default_shop'), { shop_id: SHOP_ID, shop_name: SHOP_NAME });
        assert.match(textOf(await call('get_default_shop')), new RegExp(`${SHOP_NAME}.*${SHOP_ID}`));
        assert.equal((await ok('get_shop_details')).currency_code, 'USD');
        assert.equal((await ok('get_listings')).total, 30);
        assert.equal((await ok('get_listing', { listing_id: 2000 })).state, 'draft');
        assert.equal((await ok('search_categories', { query: 'mugs' })).categories[0].taxonomy_id, 1062);
        assert.equal((await ok('list_shop_shipping_profiles')).shipping_profiles[0].shipping_profile_id, 700);
        assert.equal((await ok('get_listing_options')).processing_profiles[0].readiness_state_id, 800);
        const draft = await ok('create_listing', { listing_data: MUG });
        assert.equal(draft.state, 'draft');
        assert.equal((await ok('upload_listing_image', { listing_id: draft.listing_id, file_name: 'mug.png' })).listing_id, draft.listing_id);
        assert.equal((await ok('create_shop_shipping_profile', SHIPPING)).destinations[0].primary_cost, 7.5);
        assert.equal((await ok('create_processing_profile', { readiness_state: 'ready_to_ship', min_processing_time: 1, max_processing_time: 2 })).readiness_state, 'ready_to_ship');

        assert.match(await fails('get_listings', { limit: 1000 }), /limit/);
        stub.fail('getShop', { status: 500 }, { status: 500 }, { status: 500 });
        assert.match(await fails('get_shop_details'), /HTTP 500: Simulated failure/);
    });
}

test('a seller signs in, creates a complete draft with photos, and nothing is published', async t => {
    const { stub, port, tokenFile, call, ok, fails, stderr, images } = await setUp(t, { signedIn: false });
    writeFileSync(path.join(images, 'back.png'), PNG);
    assert.match(await fails('get_shop_details'), /Not signed in to Etsy\. Call the authenticate tool/);

    const redirect = stub.approve(signInLink(await call('authenticate')), { code: 'secret-code' });
    assert.equal(redirect.origin + redirect.pathname, `http://localhost:${port}/oauth/callback`);
    const page = await fetch(redirect);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Signed in to the shop StubPottery/);
    assert.match(textOf(await call('get_default_shop')), /StubPottery/);

    const { categories } = await ok('search_categories', { query: 'mug' });
    const { shipping_profiles } = await ok('list_shop_shipping_profiles');
    const { processing_profiles, return_policies } = await ok('get_listing_options');
    const draft = await ok('create_listing', {
        listing_data: {
            ...MUG,
            taxonomy_id: categories[0].taxonomy_id,
            shipping_profile_id: shipping_profiles[0].shipping_profile_id,
            readiness_state_id: processing_profiles[0].readiness_state_id,
            return_policy_id: return_policies[0].return_policy_id,
            when_made: '2020_2026',
            tags: ['coffee mug', 'stoneware'],
            materials: ['stoneware'],
            is_supply: false
        }
    });
    await ok('upload_listing_image', { listing_id: draft.listing_id, file_name: 'mug.png', alt_text: 'Blue mug, front', image_name: 'front.png' });
    await ok('upload_listing_image', { listing_id: draft.listing_id, file_name: 'back.png', rank: 2 });

    const [created] = stub.sent('createDraftListing');
    assert.equal(created!.fields.description, MUG.description);
    assert.equal(created!.fields.tags, 'coffee mug,stoneware');
    const [front, back] = stub.sent('uploadListingImage');
    assert.deepEqual(front!.file, { name: 'front.png', type: 'image/png', bytes: PNG });
    assert.deepEqual([front!.fields.rank, front!.fields.alt_text, back!.fields.rank], ['1', 'Blue mug, front', '2']);

    const saved = await ok('get_listing', { listing_id: draft.listing_id });
    assert.equal(saved.state, 'draft');
    assert.deepEqual([saved.shipping_profile_id, saved.return_policy_id], [700, 900]);
    assert.deepEqual(saved.images.map((image: any) => image.rank), [1, 2]);

    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.doesNotMatch(stderr(), /secret-code|stub-access|stub-refresh|stubsharedsecret/);
});

test('the sign-in callback rejects forged, replayed and refused sign-ins, and never echoes HTML', async t => {
    const { stub, port, call, tokenFile } = await setUp(t, { signedIn: false });
    const link = signInLink(await call('authenticate'));
    await call('authenticate'); // Keeps the callback open after the first link is used up.
    const callback = `http://localhost:${port}/oauth/callback`;

    assert.equal((await fetch(`${callback}?code=x&state=forged`)).status, 400);
    assert.equal((await fetch(`http://localhost:${port}/other`)).status, 404);

    const state = new URL(link).searchParams.get('state')!;
    const refused = await fetch(`${callback}?${new URLSearchParams({ state, error: '<script>alert(1)</script>' })}`);
    const html = await refused.text();
    assert.equal(refused.status, 400);
    assert.match(html, /Etsy did not grant access/);
    assert.doesNotMatch(html, /<script/);
    assert.equal((await fetch(stub.approve(link))).status, 400, 'a state works once');
    assert.equal(existsSync(tokenFile), false);

    // A failed exchange is reported in the browser, and a new link still works.
    stub.fail('token', { status: 500, body: '<html>oops</html>' });
    const failed = await fetch(stub.approve(signInLink(await call('authenticate'))));
    assert.equal(failed.status, 502);
    assert.match(await failed.text(), /Sign-in failed/);
    assert.equal((await fetch(stub.approve(signInLink(await call('authenticate'))))).status, 200);
});

test('sign-in works through an https tunnel to the local port', async t => {
    const { stub, port, call } = await setUp(t, { signedIn: false, env: { ETSY_MCP_REDIRECT_URI: 'https://tunnel.example/etsy/done' } });
    const redirect = stub.approve(signInLink(await call('authenticate')));
    assert.equal(redirect.origin + redirect.pathname, 'https://tunnel.example/etsy/done');
    assert.equal((await fetch(`http://localhost:${port}${redirect.pathname}${redirect.search}`)).status, 200);
});

test('a busy callback port is an error, not a sign-in link that cannot work', async t => {
    const { port, fails, call } = await setUp(t, { signedIn: false });
    for (const address of ['127.0.0.1', '::1']) {
        const blocker = createServer().listen(port, address);
        await once(blocker, 'listening');
        const error = await fails('authenticate');
        assert.match(error, new RegExp(`port ${port} is already in use`));
        assert.doesNotMatch(error, /https:\/\/www\.etsy\.com\/oauth/);
        await new Promise(resolve => blocker.close(resolve));
    }
    assert.ok(!(await call('authenticate')).isError);
});

test('an expired access token is refreshed once for parallel calls, and the new refresh token is saved', async t => {
    const { stub, tokenFile, ok } = await setUp(t, { expired: true });
    await Promise.all([ok('get_shop_details'), ok('list_shop_shipping_profiles'), ok('get_listing_options'), ok('get_listing', { listing_id: 1000 })]);
    assert.equal(stub.sent('token').length, 1);
    const saved = JSON.parse(readFileSync(tokenFile, 'utf8'));
    assert.equal(saved.refresh_token, '42.stub-refresh-2');
    assert.equal(saved.shop_id, SHOP_ID);
});

test('a token that Etsy rejects early is refreshed and the write is sent again', async t => {
    const { stub, ok } = await setUp(t);
    await ok('set_default_shop');
    stub.revokeAccessTokens();
    await ok('create_listing', { listing_data: MUG });
    assert.equal(stub.sent('token').length, 1);
    assert.equal(stub.state.listings.filter(listing => listing.title === MUG.title).length, 1);
});

test('two copies of the server sharing one token file both keep working after a refresh', async t => {
    const first = await setUp(t, { expired: true });
    const second = await first.connect();
    await first.ok('get_shop_details');
    await second.ok('get_shop_details');
    assert.equal(first.stub.sent('token').length, 1);
});

test('several copies of the server that need a slow refresh at once share it and keep the default shop', async t => {
    const first = await setUp(t, { expired: true });
    const copies = [first, await first.connect(), await first.connect()];
    await first.ok('set_default_shop');
    expire(first.tokenFile);
    first.stub.requests.length = 0;
    first.stub.fail('token', { delayMs: 2500 });
    for (const shop of await Promise.all(copies.map(copy => copy.ok('get_shop_details')))) assert.equal(shop.shop_name, SHOP_NAME);
    assert.equal(first.stub.sent('token').length, 1);
    assert.deepEqual(JSON.parse(readFileSync(first.tokenFile, 'utf8')).shop_id, SHOP_ID);
    assert.deepEqual(readdirSync(path.dirname(first.tokenFile)), ['tokens.json'], 'no lock or temporary file is left');
});

test('a copy that is killed while refreshing does not block the others, and a slow one is not robbed', { timeout: 30_000 }, async t => {
    const first = await setUp(t, { expired: true });
    const second = await first.connect();
    // The doomed copy never hears back from Etsy, so it dies holding the lock.
    first.stub.fail('token', { stall: true });
    const doomed = first.call('get_shop_details').catch(() => undefined);
    while (first.stub.sent('token').length === 0) await sleep(20);
    process.kill(first.pid(), 'SIGKILL');
    await doomed;
    assert.ok(existsSync(`${first.tokenFile}.lock`));
    await second.ok('get_shop_details');
    assert.equal(existsSync(`${first.tokenFile}.lock`), false);

    // A live copy may hold the lock for longer than the time after which an abandoned one is taken over.
    const third = await first.connect();
    expire(first.tokenFile);
    first.stub.requests.length = 0;
    first.stub.fail('token', { delayMs: 7000 });
    await Promise.all([second.ok('get_shop_details'), third.ok('get_shop_details')]);
    assert.equal(first.stub.sent('token').length, 1);
});

test('get_default_shop reports how the latest sign-in ended, not just the shop saved before it', async t => {
    const { stub, port, call, ok } = await setUp(t);
    await ok('set_default_shop');
    const report = async () => textOf(await call('get_default_shop'));
    const first = signInLink(await call('authenticate'));
    assert.match(await report(), /not finished.*An earlier sign-in is still in use/);
    const state = new URL(first).searchParams.get('state')!;
    await fetch(`http://localhost:${port}/oauth/callback?${new URLSearchParams({ state, error: 'access_denied' })}`);
    assert.match(await report(), /failed: Etsy did not grant access \(access_denied\).*An earlier sign-in is still in use/);

    stub.fail('token', { status: 500 });
    await fetch(stub.approve(signInLink(await call('authenticate'))));
    assert.match(await report(), /latest sign-in failed: Etsy's sign-in service refused/);
    await fetch(stub.approve(signInLink(await call('authenticate'))));
    assert.match(await report(), /The latest sign-in worked/);
});

test('a slow shop lookup for one account never puts its shop on another account', async t => {
    const { stub, call, fails, tokenFile } = await setUp(t);
    for (const operation of ['getMe', 'getShop']) {
        stub.requests.length = 0;
        stub.fail(operation, { delayMs: 1500 });
        const slow = fails('set_default_shop');
        while (stub.sent(operation).length === 0) await sleep(20);
        const user = operation === 'getMe' ? OTHER_USER : 42;
        assert.equal((await fetch(stub.approve(signInLink(await call('authenticate')), { user }))).status, 200);
        assert.match(await slow, /account changed during this request/);
        assert.equal(JSON.parse(readFileSync(tokenFile, 'utf8')).shop_id, user === OTHER_USER ? OTHER_SHOP_ID : SHOP_ID);
    }
});

test('the callback keeps listening while another link is valid or an exchange is running', async t => {
    const { stub, port, call } = await setUp(t, { signedIn: false });
    const links = [signInLink(await call('authenticate')), signInLink(await call('authenticate')), signInLink(await call('authenticate'))];
    stub.fail('token', { delayMs: 800 });
    const slow = fetch(stub.approve(links[0]!));
    while (stub.sent('token').length === 0) await sleep(20);
    assert.equal((await fetch(stub.approve(links[1]!))).status, 200);
    assert.equal((await slow).status, 200);
    assert.equal((await fetch(stub.approve(links[2]!))).status, 200);
    await assert.rejects(fetch(`http://localhost:${port}/`), 'nothing is pending any more');
});

test('a wrong shared secret is named in the browser and to the model, which is not told to sign in again', async t => {
    const { stub, call, fails } = await setUp(t, { signedIn: false, env: { ETSY_CLIENT_SECRET: 'wrong' } });
    const page = await fetch(stub.approve(signInLink(await call('authenticate'))));
    const html = await page.text();
    assert.equal(page.status, 502);
    assert.match(html, /Not connected yet.*ETSY_CLIENT_SECRET is the shared secret/);
    assert.doesNotMatch(html, /Connected to Etsy/);
    assert.match(textOf(await call('get_default_shop')), /shop could not be read.*ETSY_CLIENT_SECRET/);
    const error = await fails('get_shop_details');
    assert.match(error, /Signing in again will not help/);
    assert.doesNotMatch(error, /authenticate/);
});

test('get_listing says that Etsy hides the processing profile of a draft, so it is not taken as missing', async t => {
    const { ok } = await setUp(t);
    const draft = await ok('get_listing', { listing_id: 2000 });
    assert.equal('readiness_state_id' in draft, false);
    assert.match(draft.note, /do not create the listing again/);
    const active = await ok('get_listing', { listing_id: 1000 });
    assert.equal(active.readiness_state_id, 800);
    assert.equal(active.note, undefined);
});

test("get_listings stops at Etsy's offset limit and says what is left out", async t => {
    const { stub, ok, fails } = await setUp(t);
    const [template] = stub.state.listings;
    stub.state.listings = Array.from({ length: 12_150 }, (_, index) => ({ ...template!, listing_id: index + 1 }));
    assert.equal((await ok('get_listings', { offset: 11_900, limit: 100 })).next_offset, 12_000);
    const last = await ok('get_listings', { offset: 12_000, limit: 100 });
    assert.equal(last.next_offset, null);
    assert.match(last.note, /50 more listings exist/);
    assert.match(await fails('get_listings', { offset: 12_001 }), /offset/);
});

test('shop reviews are labelled as covering the past year', async t => {
    const { ok } = await setUp(t);
    const shop = await ok('get_shop_details');
    assert.deepEqual([shop.review_count_past_year, shop.review_average_past_year, shop.review_count], [4, 4.5, undefined]);
});

test('a refresh that fails for a passing reason keeps the sign-in, and a revoked one asks for a new sign-in', async t => {
    const { stub, tokenFile, ok, fails } = await setUp(t, { expired: true });
    stub.fail('token', { status: 503, body: 'unavailable' });
    assert.match(await fails('get_shop_details'), /The saved sign-in was kept/);
    assert.ok(existsSync(tokenFile));
    await ok('get_shop_details');

    stub.revokeAccessTokens();
    stub.fail('token', { status: 400, body: '{"error":"invalid_grant"}' });
    assert.match(await fails('get_shop_details'), /expired or was revoked\. Call the authenticate tool/);
});

test('sign-in works for the session when tokens cannot be written to disk', async t => {
    // A file where the token folder should be makes every write fail, for root too.
    const blocked = path.join(mkdtempSync(path.join(tmpdir(), 'etsy-mcp-test-')), 'blocked');
    writeFileSync(blocked, '');
    const { stub, call, ok, stderr } = await setUp(t, { signedIn: false, env: { ETSY_MCP_TOKEN_PATH: blocked } });
    assert.equal((await fetch(stub.approve(signInLink(await call('authenticate'))))).status, 200);
    assert.equal((await ok('get_shop_details')).shop_name, SHOP_NAME);
    assert.match(stderr(), /it will be lost when this server stops/);
});

test('a read-only token folder still lets a refreshed sign-in work', { skip: isRoot && 'root ignores file permissions' }, async t => {
    const { stub, tokenFile, ok } = await setUp(t, { expired: true });
    chmodSync(path.dirname(tokenFile), 0o500);
    await ok('get_shop_details');
    await ok('get_shop_details');
    assert.equal(stub.sent('token').length, 1);
});

test('rate limits are waited out when short and reported when long', async t => {
    const { stub, ok, fails } = await setUp(t);
    await ok('set_default_shop');
    stub.fail('createDraftListing', { status: 429, headers: { 'retry-after': '1' } });
    await ok('create_listing', { listing_data: MUG });
    assert.equal(stub.sent('createDraftListing').length, 2);

    stub.fail('getShop', { status: 429, headers: { 'retry-after': '3600' } });
    assert.match(await fails('get_shop_details'), /rate limit\. Try again in about 3600 seconds/);
});

test('a write is never repeated when its outcome is unknown, and the model is told how to check', async t => {
    const { stub, ok, fails } = await setUp(t);
    await ok('set_default_shop');
    stub.fail('createDraftListing', { status: 502, body: '<html>bad gateway</html>' });
    const error = await fails('create_listing', { listing_data: MUG });
    assert.match(error, /HTTP 502\..*may or may not have been created.*get_listings/);
    assert.doesNotMatch(error, /<html>/);
    assert.equal(stub.sent('createDraftListing').length, 1);

    stub.fail('uploadListingImage', { hangUp: true });
    assert.match(await fails('upload_listing_image', { listing_id: 2000, file_name: 'mug.png' }), /may or may not have been added/);
    assert.equal(stub.sent('uploadListingImage').length, 1);

    // Reads are safe to repeat.
    stub.fail('getShop', { status: 503 });
    await ok('get_shop_details');
});

test("Etsy's own explanation of a rejected request reaches the model", async t => {
    const { fails } = await setUp(t);
    assert.match(await fails('get_listing', { listing_id: 1 }), /HTTP 404: Resource not found/);
    assert.match(await fails('list_shop_shipping_profiles', { shop_id: 99 }), /HTTP 403: User does not own Shop.*signed-in seller/);
    const badKey = await setUp(t, { env: { ETSY_CLIENT_SECRET: 'wrong' } });
    assert.match(await badKey.fails('search_categories', { query: 'mug' }), /ETSY_API_KEY is the keystring and ETSY_CLIENT_SECRET is the shared secret/);
});

test('create_listing rejects input that Etsy would refuse, before calling Etsy', async t => {
    const { stub, fails, ok } = await setUp(t);
    const { shipping_profile_id: _, ...noShipping } = MUG;
    const { readiness_state_id: __, ...noReadiness } = MUG;
    assert.match(await fails('create_listing', { listing_data: noShipping }), /shipping_profile_id: required for a physical item/);
    assert.match(await fails('create_listing', { listing_data: noReadiness }), /readiness_state_id: required for a physical item/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, type: 'digital' } }), /type/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, when_made: 'last year' } }), /when_made/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, tags: ['a,b'] } }), /comma/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, price: 25.999 } }), /price: must have at most two decimals/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, item_weight: 400 } }), /item_weight_unit: required/);
    assert.match(await fails('create_listing', { listing_data: { ...MUG, item_height: 9 } }), /item_dimensions_unit: required/);
    assert.equal(stub.sent('createDraftListing').length, 0);
    await ok('create_listing', { listing_data: { ...MUG, price: 1.1, item_weight: 400, item_weight_unit: 'g', item_height: 9, item_dimensions_unit: 'cm' } });

    const { shipping_profile_id: _s, readiness_state_id: _r, ...download } = { ...MUG, type: 'download' };
    assert.equal((await ok('create_listing', { listing_data: download })).state, 'draft');
});

test('create_shop_shipping_profile needs one destination and a sensible delivery time', async t => {
    const { stub, ok, fails } = await setUp(t);
    assert.match(await fails('create_shop_shipping_profile', { ...SHIPPING, destination_country_iso: 'FR' }), /not both/);
    assert.match(await fails('create_shop_shipping_profile', { ...SHIPPING, min_delivery_days: 20 }), /max_delivery_days/);
    assert.match(await fails('create_shop_shipping_profile', { ...SHIPPING, min_processing_time: 5, max_processing_time: 2 }), /max_processing_time/);
    assert.match(await fails('create_shop_shipping_profile', { ...SHIPPING, primary_cost: 1.234 }), /two decimals/);
    assert.equal(stub.sent('createShopShippingProfile').length, 0);
    await ok('create_shop_shipping_profile', SHIPPING);
    assert.equal(stub.sent('createShopShippingProfile')[0]!.fields.origin_country_iso, 'GB');
});

test('list_shop_shipping_profiles shortens long destination lists and says how to see the rest', async t => {
    const { stub, ok, fails } = await setUp(t);
    const [profile] = stub.state.shipping as { shipping_profile_destinations: object[] }[];
    profile!.shipping_profile_destinations = Array.from({ length: 12 }, () => profile!.shipping_profile_destinations[0]!);
    const [short] = (await ok('list_shop_shipping_profiles')).shipping_profiles;
    assert.deepEqual([short.destination_count, short.destinations.length], [12, 5]);
    const [full] = (await ok('list_shop_shipping_profiles', { shipping_profile_id: 700 })).shipping_profiles;
    assert.equal(full.destinations.length, 12);
    assert.match(await fails('list_shop_shipping_profiles', { shipping_profile_id: 1 }), /no shipping profile 1/);
});

test('create_processing_profile explains a duplicate', async t => {
    const { stub, fails } = await setUp(t);
    stub.fail('createShopReadinessStateDefinition', { status: 409 });
    assert.match(await fails('create_processing_profile', { readiness_state: 'made_to_order', min_processing_time: 3, max_processing_time: 5 }), /already has this processing profile.*get_listing_options/);
});

test('get_listings pages through a shop without repeats or gaps', async t => {
    const { ok } = await setUp(t);
    const first = await ok('get_listings', { shop_id: SHOP_ID });
    assert.equal(first.next_offset, 25);
    assert.deepEqual(first.listings[0], {
        listing_id: 1000,
        title: 'Stoneware mug 1000',
        state: 'active',
        price: 25.99,
        currency_code: 'USD',
        quantity: 3,
        url: 'https://www.etsy.com/listing/1000'
    });
    const second = await ok('get_listings', { shop_id: SHOP_ID, offset: first.next_offset });
    assert.equal(second.next_offset, null);
    const ids = [...first.listings, ...second.listings].map((listing: any) => listing.listing_id);
    assert.equal(new Set(ids).size, 30);
    assert.deepEqual((await ok('get_listings', { state: 'draft' })).listings.map((listing: any) => listing.listing_id), [2000]);
});

test('search_categories ranks the closest category first and says when nothing matches', async t => {
    const { stub, ok, fails } = await setUp(t, { signedIn: false });
    const { categories, total_matches } = await ok('search_categories', { query: 'Mug', limit: 1 });
    assert.deepEqual(categories, [{ taxonomy_id: 1062, path: 'Home & Living > Kitchen & Dining > Drink & Barware > Mugs', is_most_specific: true }]);
    assert.equal(total_matches, 2);
    assert.equal((await ok('search_categories', { query: 'digital print' })).categories[0].taxonomy_id, 120);
    assert.match(await fails('search_categories', { query: 'submarine' }), /No Etsy category matches/);
    assert.equal(stub.sent('getSellerTaxonomyNodes').length, 1, 'the category tree is fetched once');
});

test('upload_listing_image reads only real images inside the image folder', async t => {
    const { stub, home, images, fails, ok } = await setUp(t);
    writeFileSync(path.join(home, 'outside.png'), PNG);
    writeFileSync(path.join(images, 'notes.png'), 'not an image');
    symlinkSync(path.join(home, 'outside.png'), path.join(images, 'link.png'));
    mkdirSync(path.join(images, 'mugs'));
    writeFileSync(path.join(images, 'mugs', '..front.png'), PNG);
    const upload = (file_name: string) => fails('upload_listing_image', { listing_id: 2000, file_name });

    assert.match(await upload('../outside.png'), /inside the image folder/);
    assert.match(await upload(path.join(home, 'outside.png')), /inside the image folder/);
    assert.match(await upload('link.png'), /link to a file outside/);
    assert.match(await upload('notes.png'), /not a JPEG, PNG or GIF/);
    assert.match(await upload('missing.png'), /no file "missing\.png".*mug\.png/);
    assert.match(await upload('mugs'), /not a file/);
    assert.equal(stub.sent('uploadListingImage').length, 0);
    await ok('upload_listing_image', { listing_id: 2000, file_name: 'mugs/..front.png' });
});

test('without app credentials the server still starts, and says what is missing', async t => {
    const { client, fails } = await setUp(t, { env: { ETSY_API_KEY: '', ETSY_CLIENT_SECRET: '' } });
    assert.equal((await client.listTools()).tools.length, 13);
    assert.match(await fails('authenticate'), /ETSY_API_KEY \(the keystring\)/);
    assert.match(await fails('get_shop_details'), /ETSY_API_KEY/);
});

test('an account without a shop gets a clear answer', async t => {
    const { stub, fails } = await setUp(t);
    stub.state.hasShop = false;
    assert.match(await fails('get_listings'), /has no shop/);
    assert.match(await fails('set_default_shop'), /has no shop/);
});

test('settings that would send credentials to a plain http host stop the server', async () => {
    for (const env of [
        { ETSY_MCP_API_BASE_URL: 'http://example.com/v3' },
        { ETSY_MCP_REDIRECT_URI: 'http://example.com/callback' },
        { ETSY_MCP_OAUTH_PORT: 'abc' },
        { ETSY_MCP_REDIRECT_URI: 'http://localhost:4000/cb', ETSY_MCP_OAUTH_PORT: '3003' }
    ]) {
        const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', chunk => (stderr += chunk));
        const code = await new Promise(resolve => child.once('close', resolve));
        assert.equal(code, 1, JSON.stringify(env));
        assert.match(stderr, new RegExp(Object.keys(env)[0]!));
    }
});

test('the process exits when the client goes away, even while a sign-in is waiting, and leaves no files behind', async t => {
    const { serverEnv, home } = await setUp(t);
    const cwd = mkdtempSync(path.join(tmpdir(), 'etsy-mcp-test-'));
    const child = spawn(process.execPath, [SERVER], { cwd, env: { ...serverEnv, ETSY_MCP_OAUTH_PORT: String(nextPort++), HOME: home }, stdio: 'pipe' });
    after(() => child.kill());
    let stdout = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'authenticate', arguments: {} } });
    while (!stdout.includes('"id":2')) await new Promise(resolve => child.stdout.once('data', resolve));
    child.stdin.end();
    assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
    for (const line of stdout.trim().split('\n')) assert.equal(JSON.parse(line).jsonrpc, '2.0');
    assert.equal(existsSync(path.join(cwd, 'logs')), false);
});
