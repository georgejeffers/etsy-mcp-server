/**
 * A local stand-in for the Etsy API. It checks every request and its own replies against etsy-spec.json, which is extracted
 * from Etsy's OpenAPI file, and follows the OAuth rules in Etsy's authentication guide. It cannot show how live Etsy behaves
 * beyond those documents.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const KEYSTRING = 'stubkeystring';
export const SHARED_SECRET = 'stubsharedsecret';
export const SHOP_ID = 12345678;
export const SHOP_NAME = 'StubPottery';
/** A second seller, for tests that switch accounts. */
export const OTHER_USER = 77;
export const OTHER_SHOP_ID = 87654321;

interface Schema {
    type?: string;
    enum?: string[];
    minimum?: number;
    maximum?: number;
    nullable?: boolean;
    required?: string[];
    properties?: Record<string, Schema>;
    items?: Schema;
}
interface Operation {
    operationId: string;
    method: string;
    path: string;
    scopes: string[];
    query: Record<string, Schema>;
    body?: Schema & { contentType: string };
    success: { status: number; schema: Schema };
}
const spec = JSON.parse(readFileSync(new URL('etsy-spec.json', import.meta.url), 'utf8')) as { operations: Operation[] };

export interface Recorded {
    operationId: string;
    path: string;
    query: Record<string, string>;
    fields: Record<string, string>;
    file?: { name: string; type: string; bytes: Buffer };
}
interface Fault {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
    /** Do the work, then drop the connection instead of answering. */
    hangUp?: boolean;
    /** Do the work, then answer after this many milliseconds. */
    delayMs?: number;
    /** Never answer, and do no work. */
    stall?: boolean;
}

export async function startEtsyStub(port = 0) {
    const requests: Recorded[] = [];
    const faults = new Map<string, Fault[]>();
    const grants = new Map<string, { challenge: string; redirectUri: string; scopes: string[]; user: number }>();
    const accessTokens = new Map<string, string[]>();
    const refreshTokens = new Map<string, string[]>();
    let tokenCount = 0;
    let nextId = 5000;

    const usd = (amount: number) => ({ amount: Math.round(amount * 100), divisor: 100, currency_code: 'USD' });
    const listing = (listing_id: number, state: string, fields: Record<string, unknown> = {}) => ({
        listing_id,
        shop_id: SHOP_ID,
        title: `Stoneware mug ${listing_id}`,
        description: 'A hand-thrown mug.',
        state,
        quantity: 3,
        url: `https://www.etsy.com/listing/${listing_id}`,
        listing_type: 'physical',
        tags: ['mug'],
        materials: ['stoneware'],
        price: usd(25.99),
        taxonomy_id: 1062,
        who_made: 'i_did',
        when_made: 'made_to_order',
        images: [] as Record<string, unknown>[],
        ...fields
    });
    const state = {
        listings: [...Array.from({ length: 30 }, (_, index) => listing(1000 + index, 'active')), listing(2000, 'draft')],
        shipping: [
            {
                shipping_profile_id: 700,
                title: 'US standard',
                origin_country_iso: 'US',
                is_deleted: false,
                profile_type: 'manual',
                shipping_profile_destinations: [
                    { destination_country_iso: 'US', destination_region: 'none', primary_cost: usd(5), secondary_cost: usd(2), min_delivery_days: 3, max_delivery_days: 5 }
                ]
            }
        ] as Record<string, unknown>[],
        processing: [{ shop_id: SHOP_ID, readiness_state_id: 800, readiness_state: 'made_to_order', min_processing_days: 3, max_processing_days: 5 }] as Record<string, unknown>[],
        returns: [{ return_policy_id: 900, shop_id: SHOP_ID, accepts_returns: true, accepts_exchanges: false, return_deadline: 30 }],
        hasShop: true
    };
    const taxonomy = [
        {
            id: 891,
            level: 1,
            name: 'Home & Living',
            children: [
                {
                    id: 1056,
                    level: 2,
                    name: 'Kitchen & Dining',
                    children: [{ id: 1061, level: 3, name: 'Drink & Barware', children: [{ id: 1062, level: 4, name: 'Mugs', children: [] }] }]
                }
            ]
        },
        { id: 1, level: 1, name: 'Accessories', children: [{ id: 2, level: 2, name: 'Mug Cozies', children: [] }] },
        { id: 66, level: 1, name: 'Art & Collectibles', children: [{ id: 119, level: 2, name: 'Prints', children: [{ id: 120, level: 3, name: 'Digital Prints', children: [] }] }] }
    ];

    function answer(request: Recorded, user: number): unknown {
        const { operationId, path, query, fields } = request;
        const page = <T>(rows: T[]) => {
            const offset = Number(query.offset ?? 0);
            return { count: rows.length, results: rows.slice(offset, offset + Number(query.limit ?? 25)) };
        };
        const withoutImages = ({ images: _, ...rest }: (typeof state.listings)[number]) => rest;
        const find = () => state.listings.find(entry => path.includes(`/listings/${entry.listing_id}`));
        switch (operationId) {
            case 'getMe':
                return { user_id: user, ...(state.hasShop && { shop_id: user === OTHER_USER ? OTHER_SHOP_ID : SHOP_ID }) };
            case 'getShop':
                return { ...(path.endsWith(String(OTHER_SHOP_ID)) ? { shop_id: OTHER_SHOP_ID, shop_name: 'OtherShop' } : { shop_id: SHOP_ID, shop_name: SHOP_NAME }), title: null, review_count: 4, review_average: 4.5, currency_code: 'USD', url: `https://www.etsy.com/shop/${SHOP_NAME}`, listing_active_count: 30, transaction_sold_count: 12 };
            case 'findAllActiveListingsByShop':
                return page(state.listings.filter(entry => entry.state === 'active').map(withoutImages));
            case 'getListingsByShop':
                return page(state.listings.filter(entry => entry.state === (query.state ?? 'active')).map(withoutImages));
            case 'getListing': {
                // Etsy reports the processing profile of active listings only.
                const found = find();
                return found && { ...found, readiness_state_id: found.state === 'active' ? 800 : null };
            }
            case 'getSellerTaxonomyNodes':
                return { count: taxonomy.length, results: taxonomy };
            case 'getShopShippingProfiles':
                return { count: state.shipping.length, results: state.shipping };
            case 'getShopReadinessStateDefinitions':
                return page(state.processing);
            case 'getShopReturnPolicies':
                return { count: state.returns.length, results: state.returns };
            case 'createDraftListing': {
                const created = listing(nextId++, 'draft', {
                    title: fields.title,
                    description: fields.description,
                    price: usd(Number(fields.price)),
                    quantity: Number(fields.quantity),
                    listing_type: fields.type ?? 'physical',
                    tags: fields.tags?.split(',') ?? [],
                    materials: fields.materials?.split(',') ?? [],
                    ...(fields.shipping_profile_id && { shipping_profile_id: Number(fields.shipping_profile_id) }),
                    ...(fields.return_policy_id && { return_policy_id: Number(fields.return_policy_id) })
                });
                state.listings.push(created);
                return withoutImages(created);
            }
            case 'uploadListingImage': {
                const target = find();
                if (!target) return undefined;
                const image = {
                    listing_id: target.listing_id,
                    listing_image_id: nextId++,
                    rank: Number(fields.rank ?? 1),
                    alt_text: fields.alt_text ?? '',
                    url_fullxfull: 'https://i.etsystatic.com/stub.jpg'
                };
                target.images.push(image);
                return image;
            }
            case 'createShopShippingProfile': {
                const { title, origin_country_iso, destination_country_iso, destination_region } = fields;
                const created = {
                    shipping_profile_id: nextId++,
                    title,
                    origin_country_iso,
                    is_deleted: false,
                    profile_type: 'manual',
                    shipping_profile_destinations: [
                        {
                            destination_country_iso: destination_country_iso ?? '',
                            destination_region: destination_region ?? 'none',
                            primary_cost: usd(Number(fields.primary_cost)),
                            secondary_cost: usd(Number(fields.secondary_cost)),
                            min_delivery_days: Number(fields.min_delivery_days),
                            max_delivery_days: Number(fields.max_delivery_days)
                        }
                    ]
                };
                state.shipping.push(created);
                return created;
            }
            case 'createShopReadinessStateDefinition': {
                const created = {
                    shop_id: SHOP_ID,
                    readiness_state_id: nextId++,
                    readiness_state: fields.readiness_state,
                    min_processing_days: Number(fields.min_processing_time),
                    max_processing_days: Number(fields.max_processing_time)
                };
                state.processing.push(created);
                return created;
            }
        }
        throw new Error(`The stub has no reply for ${operationId}`);
    }

    /** Rules that Etsy states in prose rather than in the schema. */
    function proseRules({ operationId, fields }: Recorded): string | undefined {
        if (operationId === 'createDraftListing' && (fields.type ?? 'physical') === 'physical' && !(fields.shipping_profile_id && fields.readiness_state_id)) {
            return 'shipping_profile_id and readiness_state_id are required for physical listings';
        }
        if (operationId === 'createShopShippingProfile') {
            if (!fields.destination_country_iso === !fields.destination_region) return 'pass a country or a region, but not both';
            if (!(fields.shipping_carrier_id && fields.mail_class) && !(fields.min_delivery_days && fields.max_delivery_days)) {
                return 'pass shipping_carrier_id and mail_class, or min_delivery_days and max_delivery_days';
            }
        }
        return undefined;
    }

    function issueTokens(scopes: string[], user = 42) {
        tokenCount++;
        const access_token = `${user}.stub-access-${tokenCount}`;
        const refresh_token = `${user}.stub-refresh-${tokenCount}`;
        accessTokens.set(access_token, scopes);
        refreshTokens.set(refresh_token, scopes);
        return { access_token, refresh_token, token_type: 'Bearer', expires_in: 3600, scope: scopes.join(' ') };
    }

    function token(form: Record<string, string>): { status: number; body: unknown } {
        const refuse = (error: string, error_description: string) => ({ status: 400, body: { error, error_description } });
        if (form.client_id !== KEYSTRING) return refuse('invalid_client', 'client_id must be the keystring alone');
        if (form.grant_type === 'authorization_code') {
            const grant = grants.get(form.code ?? '');
            grants.delete(form.code ?? '');
            if (!grant) return refuse('invalid_grant', 'code is unknown or was already used');
            if (grant.redirectUri !== form.redirect_uri) return refuse('invalid_grant', 'redirect_uri does not match');
            const verifier = form.code_verifier ?? '';
            if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return refuse('invalid_request', 'code_verifier is malformed');
            if (createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) return refuse('invalid_grant', 'code_verifier does not match');
            return { status: 200, body: issueTokens(grant.scopes, grant.user) };
        }
        if (form.grant_type === 'refresh_token') {
            const scopes = refreshTokens.get(form.refresh_token ?? '');
            if (!scopes) return refuse('invalid_grant', 'refresh token is unknown or was already used');
            refreshTokens.delete(form.refresh_token!);
            return { status: 200, body: issueTokens(scopes, Number(form.refresh_token!.split('.')[0])) };
        }
        return refuse('unsupported_grant_type', '');
    }

    const server = createServer(async (request, response) => {
        const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
            response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
        const url = new URL(request.url!, 'http://stub');
        const contentType = request.headers['content-type'] ?? '';
        const { fields, file } = await readBody(request, contentType);

        const isToken = request.method === 'POST' && url.pathname === '/v3/public/oauth/token';
        const operation = spec.operations.find(
            entry => entry.method === request.method && new RegExp(`^${entry.path.replace(/\{\w+\}/g, '[1-9]\\d*')}$`).test(url.pathname)
        );
        const operationId = isToken ? 'token' : operation?.operationId;
        if (!operationId) return send(404, { error: `No such endpoint: ${request.method} ${url.pathname}` });
        const recorded: Recorded = { operationId, path: url.pathname, query: Object.fromEntries(url.searchParams), fields, file };
        requests.push(recorded);

        const fault = faults.get(operationId)?.shift();
        if (fault?.stall) return;
        if (fault?.status) return send(fault.status, fault.body ?? { error: 'Simulated failure' }, fault.headers);
        if (isToken) {
            if (!contentType.startsWith('application/x-www-form-urlencoded')) return send(415, { error: 'invalid_request' });
            const { status, body } = token(fields);
            if (fault?.delayMs) await sleep(fault.delayMs);
            return send(status, body);
        }

        if (request.headers['x-api-key'] !== `${KEYSTRING}:${SHARED_SECRET}`) return send(401, { error: 'x-api-key must be keystring:shared_secret' });
        const bearer = request.headers.authorization?.replace(/^Bearer /, '');
        const scopes = bearer === undefined ? [] : accessTokens.get(bearer);
        if (!scopes) return send(401, { error: 'invalid_token', error_description: 'access token is expired or unknown' });
        const lacking = operation!.scopes.filter(scope => !scopes.includes(scope));
        if (lacking.length > 0) return send(bearer ? 403 : 401, { error: `insufficient_scope: ${lacking.join(' ')}` });
        const foreign = url.pathname.match(/\/shops\/(\d+)/)?.[1];
        if (foreign && Number(foreign) !== SHOP_ID && operationId !== 'getShop') return send(403, { error: 'User does not own Shop' });

        const { body, query, success } = operation!;
        if (body && !contentType.startsWith(body.contentType)) return send(415, { error: `Content-Type must be ${body.contentType}` });
        const problem =
            checkFields(recorded.query, query, Object.keys(query).filter(name => query[name]!.required)) ??
            (body && checkFields(file ? { ...fields, image: file.name } : fields, body.properties!, body.required ?? [])) ??
            proseRules(recorded);
        if (problem) return send(400, { error: problem });

        const reply = answer(recorded, Number(bearer?.split('.')[0]));
        if (reply === undefined) return send(404, { error: 'Resource not found' });
        checkReply(reply, success.schema, operationId);
        if (fault?.delayMs) await sleep(fault.delayMs);
        if (fault?.hangUp) return request.socket.destroy();
        send(success.status, reply);
    });
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));

    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3`,
        requests,
        state,
        issueTokens,
        sent: (operationId: string) => requests.filter(request => request.operationId === operationId),
        /** The next requests to this operation fail, one per fault. */
        fail(operationId: string, ...next: Fault[]) {
            faults.set(operationId, next);
        },
        revokeAccessTokens: () => accessTokens.clear(),
        /** Plays the seller approving access in the browser: checks the link and returns the URL that Etsy redirects to. */
        approve(link: string, { code = `stub-code-${grants.size}`, user = 42 } = {}): URL {
            const { origin, pathname, searchParams } = new URL(link);
            const value = (name: string) => searchParams.get(name) ?? '';
            if (`${origin}${pathname}` !== 'https://www.etsy.com/oauth/connect') throw new Error(`Wrong sign-in address: ${origin}${pathname}`);
            if (value('response_type') !== 'code' || value('code_challenge_method') !== 'S256' || !value('state')) throw new Error(`Wrong sign-in link: ${link}`);
            if (value('client_id') !== KEYSTRING) throw new Error('client_id must be the keystring alone');
            grants.set(code, { challenge: value('code_challenge'), redirectUri: value('redirect_uri'), scopes: value('scope').split(' '), user });
            const redirect = new URL(value('redirect_uri'));
            redirect.search = new URLSearchParams({ code, state: value('state') }).toString();
            return redirect;
        },
        close: () => {
            server.closeAllConnections();
            server.close();
        }
    };
}

async function readBody(request: IncomingMessage, contentType: string): Promise<Pick<Recorded, 'fields' | 'file'>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return { fields: {} };
    if (!/^(application\/x-www-form-urlencoded|multipart\/form-data)/.test(contentType)) return { fields: {} };
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': contentType } }).formData();
    const fields: Record<string, string> = {};
    let file: Recorded['file'];
    for (const [name, value] of form) {
        if (typeof value === 'string') fields[name] = value;
        else file = { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) };
    }
    return { fields, file };
}

function checkFields(values: Record<string, string>, schemas: Record<string, Schema>, required: string[]): string | undefined {
    for (const name of required) if (!values[name]) return `${name} is required`;
    for (const [name, value] of Object.entries(values)) {
        const schema = schemas[name];
        if (!schema) return `${name} is not a parameter of this endpoint`;
        const allowed = schema.enum ?? schema.items?.enum;
        const parts = schema.type === 'array' ? value.split(',') : [value];
        if (allowed && !parts.every(part => allowed.includes(part))) return `${name} must be one of ${allowed.join(', ')}`;
        if (schema.type === 'boolean' && !/^(true|false)$/.test(value)) return `${name} must be a boolean`;
        if (schema.type === 'integer' && !/^-?\d+$/.test(value)) return `${name} must be an integer`;
        if (schema.type === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) return `${name} must be a number`;
        if (schema.minimum !== undefined && Number(value) < schema.minimum) return `${name} must be at least ${schema.minimum}`;
        if (schema.maximum !== undefined && Number(value) > schema.maximum) return `${name} must be at most ${schema.maximum}`;
    }
    return undefined;
}

/** Keeps the stub honest: it may only send fields that Etsy documents, with the documented types. */
function checkReply(value: unknown, schema: Schema, where: string): void {
    if (value === null && schema.nullable) return;
    if (schema.type === 'array') return (value as unknown[]).forEach((item, index) => schema.items && checkReply(item, schema.items, `${where}[${index}]`));
    if (schema.properties) {
        for (const [name, field] of Object.entries(value as object)) {
            if (!schema.properties[name]) throw new Error(`Stub reply ${where}.${name} is not in Etsy's schema`);
            checkReply(field, schema.properties[name], `${where}.${name}`);
        }
        return;
    }
    const type = typeof value;
    const expected = schema.type === 'integer' ? 'number' : schema.type;
    if (expected && type !== expected) throw new Error(`Stub reply ${where} is ${type}, but Etsy's schema says ${schema.type}`);
    if (schema.enum && !schema.enum.includes(value as string)) throw new Error(`Stub reply ${where} is not one of ${schema.enum.join(', ')}`);
}

// `node test/etsyStub.ts <token directory>` runs the stub on its own with a seller already signed in, for trying the server by hand.
if (process.argv[1] === import.meta.filename) {
    const { writeFileSync } = await import('node:fs');
    const stub = await startEtsyStub(4010);
    const tokens = stub.issueTokens(['listings_r', 'listings_w', 'shops_r', 'shops_w']);
    writeFileSync(`${process.argv[2]}/tokens.json`, JSON.stringify({ ...tokens, expires_at: Date.now() + 3_600_000 }));
    console.log(`ETSY_API_KEY=${KEYSTRING} ETSY_CLIENT_SECRET=${SHARED_SECRET} ETSY_MCP_API_BASE_URL=${stub.url} ETSY_MCP_TOKEN_PATH=${process.argv[2]}`);
}
