import { readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SIGN_IN_TTL_MS, type Auth } from './auth.ts';
import { CallbackServer } from './callbackServer.ts';
import { flattenCategories, searchCategories, type Category } from './categories.ts';
import { PACKAGE_ROOT, type Config } from './config.ts';
import { EtsyError, type EtsyApi } from './etsyApi.ts';
import { readListingImage } from './images.ts';
import { log } from './log.ts';
import type { Shops } from './shops.ts';

const { version } = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string };

const INSTRUCTIONS = `Reads an Etsy seller's own shop and creates draft listings in it. It cannot publish, edit or delete listings, and it does not handle orders.
To create a listing: search_categories for taxonomy_id; for physical items also list_shop_shipping_profiles and get_listing_options; then create_listing; then upload_listing_image for each photo. The seller reviews and publishes the draft in Etsy's Shop Manager.
If a tool says the user is not signed in, call authenticate.`;

const READ = { readOnlyHint: true, openWorldHint: true };
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

/** Etsy's pagination limit: https://developers.etsy.com/documentation/essentials/urlsyntax#pagination */
const MAX_OFFSET = 12_000;

const id = () => z.number().int().positive();
const shopId = id().optional().describe("Numeric Etsy shop ID. Leave it out to use the signed-in seller's own shop.");

// Reply fields. Etsy leaves many of them null, and a missing one must not turn a successful call into an error.
const text = z.string().nullable().catch(null);
const number = z.number().nullable().catch(null);
const flag = z.boolean().nullable().catch(null);
const strings = z.array(z.string()).catch([]);
const note = z.string().optional().describe('Something to know before drawing conclusions from this result.');

const shopReply = z.object({ shop_id: id(), shop_name: text });

const shopDetailsReply = shopReply.extend({
    title: text,
    url: text,
    announcement: text,
    currency_code: text,
    shop_location_country_iso: text,
    is_vacation: flag,
    vacation_message: text,
    listing_active_count: number,
    digital_listing_count: number,
    transaction_sold_count: number,
    review_count_past_year: number,
    review_average_past_year: number,
    num_favorers: number,
    is_eea_trader_for_physical_listings: flag,
    is_eea_trader_for_digital_listings: flag
});

const listingSummary = z.object({
    listing_id: id(),
    title: text,
    state: text,
    price: number.describe('The lowest price if the listing has variations.'),
    currency_code: text,
    quantity: number,
    url: text
});

const imageReply = z.object({
    listing_image_id: id(),
    rank: number,
    alt_text: text,
    url_fullxfull: text
});

const listingReply = listingSummary.extend({
    shop_id: number,
    description: text,
    listing_type: text,
    who_made: text,
    when_made: text,
    taxonomy_id: number,
    tags: strings,
    materials: strings,
    shipping_profile_id: number,
    readiness_state_id: number.optional().describe('Present only for active listings. Etsy does not report it for drafts and other states.'),
    return_policy_id: number,
    has_variations: flag,
    num_favorers: number,
    updated_timestamp: number.describe('Seconds since the Unix epoch.'),
    images: z.array(imageReply),
    note
});

const shippingProfileReply = z.object({
    shipping_profile_id: id(),
    title: text,
    origin_country_iso: text,
    profile_type: text.describe('"calculated" profiles need item weight and dimensions on the listing.'),
    destination_count: z.number(),
    destinations: z.array(
        z.object({
            destination_country_iso: text,
            destination_region: text,
            primary_cost: number,
            secondary_cost: number,
            currency_code: text,
            min_delivery_days: number,
            max_delivery_days: number
        })
    )
});

const processingProfileReply = z.object({
    readiness_state_id: id(),
    readiness_state: text,
    min_processing_days: number,
    max_processing_days: number
});

const returnPolicyReply = z.object({
    return_policy_id: id(),
    accepts_returns: flag,
    accepts_exchanges: flag,
    return_deadline: number.describe('Days.')
});

const categoryReply = z.object({ taxonomy_id: id(), path: z.string(), is_most_specific: z.boolean() });

/** Etsy takes lists as one comma-separated string, so a comma inside an item would split it in two. */
const phrase = z.string().min(1).regex(/^[^,]+$/, 'must not contain a comma');

/** Etsy prices have at most two decimals. Rounding quietly would list the item at a price nobody chose. */
const amount = () => z.number().refine(value => Math.round(value * 100) / 100 === value, 'must have at most two decimals');

const listingInput = z
    .object({
        title: z.string().min(1).describe('Listing title. Etsy allows each of the characters % : & + only once.'),
        description: z.string().min(1).describe('Description shown to buyers, as plain text.'),
        price: amount().positive().describe("Price of one item in the shop's currency, such as 25.99."),
        quantity: z.number().int().positive().describe('How many are for sale.'),
        who_made: z.enum(['i_did', 'someone_else', 'collective']).describe('Who made it. "collective" means a member of the shop. Ask the seller if unknown.'),
        when_made: z
            .string()
            .regex(/^(made_to_order|before_\d{4}|\d{4}_\d{4}|1[789]\d0s)$/)
            .describe(
                'When it was made. In 2026 Etsy accepts: made_to_order, 2020_2026, 2010_2019, 2007_2009, before_2007, 2000_2006, 1990s, 1980s, and so on by decade to 1900s, then 1800s, 1700s, before_1700. The recent ranges move by one year each January, so in 2027 use 2020_2027. Ask the seller if unknown.'
            ),
        taxonomy_id: id().describe('Category ID from search_categories.'),
        type: z
            .enum(['physical', 'download', 'both'])
            .describe('"download" is a digital product. This server cannot attach the digital file, so the seller adds it in Shop Manager.'),
        shipping_profile_id: id().optional().describe('From list_shop_shipping_profiles. Required for physical items.'),
        readiness_state_id: id().optional().describe('Processing profile ID from get_listing_options. Required for physical items.'),
        return_policy_id: id().optional().describe('From get_listing_options. Recommended for physical items.'),
        tags: z.array(phrase).max(13).optional().describe('Search tags of up to 20 characters each, such as "ceramic mug".'),
        materials: z.array(phrase).optional().describe('Materials, such as "stoneware". Letters, numbers and spaces only.'),
        is_supply: z.boolean().optional().describe('True for a craft supply or tool, false for a finished product.'),
        item_weight: z.number().positive().optional().describe('Needed when the shipping profile is "calculated".'),
        item_weight_unit: z.enum(['oz', 'lb', 'g', 'kg']).optional().describe('Required with item_weight.'),
        item_length: z.number().positive().optional(),
        item_width: z.number().positive().optional(),
        item_height: z.number().positive().optional(),
        item_dimensions_unit: z.enum(['in', 'ft', 'mm', 'cm', 'm', 'yd', 'inches']).optional().describe('Required with item_length, item_width or item_height.')
    })
    .refine(data => data.type !== 'physical' || data.shipping_profile_id, {
        path: ['shipping_profile_id'],
        message: 'required for a physical item. Get one from list_shop_shipping_profiles.'
    })
    .refine(data => data.type !== 'physical' || data.readiness_state_id, {
        path: ['readiness_state_id'],
        message: 'required for a physical item. Get one from get_listing_options.'
    })
    .refine(data => !data.item_weight || data.item_weight_unit, { path: ['item_weight_unit'], message: 'required with item_weight' })
    .refine(data => !(data.item_length || data.item_width || data.item_height) || data.item_dimensions_unit, {
        path: ['item_dimensions_unit'],
        message: 'required with item_length, item_width or item_height'
    });

const CHECK_DRAFTS = 'The draft may or may not have been created. Look for it with get_listings and state "draft" before trying again, to avoid a duplicate.';
const CHECK_IMAGES = 'The image may or may not have been added. Check with get_listing before trying again.';
const CHECK_SHIPPING = 'The profile may or may not have been created. Check with list_shop_shipping_profiles before trying again.';
const CHECK_PROCESSING = 'The profile may or may not have been created. Check with get_listing_options before trying again.';

export function createServer({ config, auth, api, shops }: { config: Config; auth: Auth; api: EtsyApi; shops: Shops }): McpServer {
    const server = new McpServer({ name: 'etsy-mcp-server', title: 'Etsy seller tools', version }, { instructions: INSTRUCTIONS });

    const callback = new CallbackServer(config, auth, async (code, signIn) => {
        try {
            await auth.finishSignIn(code, signIn);
        } catch (error) {
            const reason = (error as Error).message;
            log(`Sign-in failed: ${reason}`);
            auth.recordResult(signIn, false, `The latest sign-in failed: ${reason}`);
            return { status: 502, title: 'Sign-in failed', message: `${reason} Ask your assistant for a new link to try again.` };
        }
        try {
            const shop = await shops.lookUp();
            const result = shop ? `Signed in to the shop ${shop.shop_name}.` : 'Signed in, but this Etsy account has no shop.';
            auth.recordResult(signIn, true, result);
            return { status: 200, title: 'Connected to Etsy', message: `${result} You can close this window.` };
        } catch (error) {
            const reason = (error as Error).message;
            log(`Signed in, but the shop lookup failed: ${reason}`);
            auth.recordResult(signIn, true, `Etsy approved the latest sign-in, but the shop could not be read: ${reason}`);
            return { status: 502, title: 'Not connected yet', message: `Etsy approved the sign-in, but the shop could not be read. ${reason}` };
        }
    });

    let categories: Promise<Category[]> | undefined;
    const loadCategories = () =>
        (categories ??= api.getPublic('/seller-taxonomy/nodes').then(
            reply => flattenCategories((reply as { results: Parameters<typeof flattenCategories>[0] }).results),
            error => {
                categories = undefined;
                throw error;
            }
        ));

    server.registerTool(
        'authenticate',
        {
            title: 'Sign in to Etsy',
            description:
                'Starts an Etsy sign-in and returns a link for the user to open in a browser on the computer running this server. Use it when another tool says the user is not signed in, or to switch accounts. The sign-in is not complete when this returns: wait for the user to say they approved it, then continue. It is remembered between sessions.',
            annotations: CREATE
        },
        async () => {
            const { url, state } = auth.beginSignIn();
            try {
                await callback.open();
            } catch (error) {
                const signIn = auth.takePending(state);
                if (signIn) auth.recordResult(signIn, false, 'The latest sign-in could not be started.');
                throw error;
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `Give the user this link to open in a browser on this computer and approve access:\n\n${url}\n\nIt works once and expires in ${SIGN_IN_TTL_MS / 60_000} minutes. The Etsy app must list exactly this callback URL: ${config.redirectUri}\n\nNobody is signed in by this call alone. After the user confirms, call get_default_shop, which reports whether it worked.`
                    }
                ]
            };
        }
    );

    server.registerTool(
        'get_default_shop',
        {
            title: 'Get default shop',
            description:
                'Shows which shop the other tools use when no shop_id is given, and how the latest sign-in of this session ended. Call it after authenticate. Reads saved information only, without calling Etsy. For shop statistics or settings use get_shop_details.',
            annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async () => {
            const shop = shops.saved();
            const signIn = auth.latestSignIn();
            const current = shop && `The default shop is ${shop.shop_name} (shop_id ${shop.shop_id}).`;
            if (signIn && !signIn.approved) {
                return message(`${signIn.message} ${current ? `An earlier sign-in is still in use. ${current}` : 'No default shop is saved.'}`);
            }
            if (current) return message(signIn ? `The latest sign-in worked. ${current}` : current);
            return message(`${signIn ? `${signIn.message} ` : ''}No default shop is saved. Call set_default_shop, which also reports whether the user is signed in.`);
        }
    );

    server.registerTool(
        'set_default_shop',
        {
            title: 'Set default shop',
            description:
                "Looks up the signed-in seller's own shop on Etsy and saves it as the default. Rarely needed, because signing in does this already. It takes no shop_id: to read another shop, pass shop_id to that tool.",
            outputSchema: shopReply,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
        },
        async () => {
            const shop = await shops.lookUp();
            if (!shop) throw new Error('The signed-in Etsy account has no shop, so no default was set.');
            return { structuredContent: shopReply.parse(shop) };
        }
    );

    server.registerTool(
        'get_shop_details',
        {
            title: 'Get shop details',
            description:
                "Gets a shop's public profile: name, URL, currency, location, holiday status, active listing count, total sales count, favourites, and the number and average of reviews from the past year only. It does not include orders, revenue or listings.",
            inputSchema: z.object({ shop_id: shopId }),
            outputSchema: shopDetailsReply,
            annotations: READ
        },
        async args => {
            const shop = (await api.get(`/shops/${await shops.idFor(args.shop_id)}`)) as Reply;
            return {
                structuredContent: shopDetailsReply.parse({
                    ...shop,
                    review_count_past_year: shop.review_count,
                    review_average_past_year: shop.review_average
                })
            };
        }
    );

    server.registerTool(
        'get_listings',
        {
            title: 'List shop listings',
            description:
                "Lists one shop's listings in one state as short summaries. Use get_listing for the description, tags and photos of one of them. It does not search the Etsy marketplace.",
            inputSchema: z.object({
                shop_id: shopId,
                state: z
                    .enum(['active', 'draft', 'inactive', 'expired', 'sold_out'])
                    .default('active')
                    .describe("Every state except active works only for the signed-in seller's own shop."),
                limit: z.number().int().min(1).max(100).default(25).describe('Listings per page.'),
                offset: z.number().int().min(0).max(MAX_OFFSET).default(0).describe('Listings to skip. Pass next_offset from the previous page.')
            }),
            outputSchema: z.object({
                total: z.number().describe('Listings in this state across all pages.'),
                listings: z.array(listingSummary),
                next_offset: z.number().nullable().describe('Null when no further page can be read.'),
                note
            }),
            annotations: READ
        },
        async ({ shop_id, state, limit, offset }) => {
            const shop = await shops.idFor(shop_id);
            const reply = (state === 'active'
                ? await api.get(`/shops/${shop}/listings/active`, { limit, offset })
                : await api.get(`/shops/${shop}/listings`, { state, limit, offset })) as { count: number; results: Reply[] };
            const next = offset + reply.results.length;
            const more = reply.results.length > 0 && next < reply.count;
            return {
                structuredContent: {
                    total: reply.count,
                    listings: reply.results.map(listing => listingSummary.parse(withPrice(listing))),
                    next_offset: more && next <= MAX_OFFSET ? next : null,
                    ...(more && next > MAX_OFFSET && { note: `${reply.count - next} more listings exist, but Etsy does not page past offset ${MAX_OFFSET}.` })
                }
            };
        }
    );

    server.registerTool(
        'get_listing',
        {
            title: 'Get one listing',
            description:
                "Gets one listing in full: description, price, tags, materials, category, profile IDs and photos. Use it to check a draft's text and photos after creating it, or to copy settings from an existing listing. Drafts are visible only in the signed-in seller's own shop.",
            inputSchema: z.object({ listing_id: id().describe('Listing ID from get_listings or create_listing.') }),
            outputSchema: listingReply,
            annotations: READ
        },
        async ({ listing_id }) => {
            const listing = (await api.get(`/listings/${listing_id}`, { includes: 'Images' })) as Reply;
            const { readiness_state_id, ...reply } = listingReply.parse({ ...withPrice(listing), images: listing.images ?? [] });
            if (readiness_state_id || reply.state === 'active' || reply.listing_type === 'download') {
                return { structuredContent: { ...reply, readiness_state_id } };
            }
            return {
                structuredContent: {
                    ...reply,
                    note: 'Etsy reports the processing profile (readiness_state_id) of active listings only. Its absence here does not mean that it is missing, so do not create the listing again because of it.'
                }
            };
        }
    );

    server.registerTool(
        'search_categories',
        {
            title: 'Search Etsy categories',
            description:
                "Finds the taxonomy_id that create_listing needs by searching Etsy's seller category names. Search for the kind of product in English, such as \"mug\" or \"wall art print\", and pick the most specific category that fits. Works without signing in.",
            inputSchema: z.object({
                query: z.string().min(1).describe('One to three words for the kind of product, not the listing title.'),
                limit: z.number().int().min(1).max(50).default(10).describe('Most results to return, best match first.')
            }),
            outputSchema: z.object({
                total_matches: z.number(),
                categories: z.array(categoryReply)
            }),
            annotations: { ...READ, idempotentHint: true }
        },
        async ({ query, limit }) => {
            const matches = searchCategories(await loadCategories(), query);
            if (matches.length === 0) throw new Error(`No Etsy category matches "${query}". Try one broader English word, such as "jewelry" or "print".`);
            return { structuredContent: { total_matches: matches.length, categories: matches.slice(0, limit) } };
        }
    );

    server.registerTool(
        'list_shop_shipping_profiles',
        {
            title: 'List shipping profiles',
            description:
                "Lists the signed-in seller's shipping profiles with their destinations and costs. Use it to get the shipping_profile_id that create_listing needs for a physical item. Shows up to 5 destinations per profile: pass shipping_profile_id to see all destinations of one.",
            inputSchema: z.object({ shop_id: shopId, shipping_profile_id: id().optional().describe('Show only this profile, with every destination.') }),
            outputSchema: z.object({ shipping_profiles: z.array(shippingProfileReply) }),
            annotations: READ
        },
        async ({ shop_id, shipping_profile_id }) => {
            const reply = (await api.get(`/shops/${await shops.idFor(shop_id)}/shipping-profiles`)) as { results: Reply[] };
            const profiles = reply.results.filter(profile => !profile.is_deleted).map(profile => shippingProfileReply.parse(flattenDestinations(profile)));
            if (shipping_profile_id) {
                const found = profiles.filter(profile => profile.shipping_profile_id === shipping_profile_id);
                if (found.length === 0) throw new Error(`The shop has no shipping profile ${shipping_profile_id}. Call this tool without shipping_profile_id to list them.`);
                return { structuredContent: { shipping_profiles: found } };
            }
            return { structuredContent: { shipping_profiles: profiles.map(profile => ({ ...profile, destinations: profile.destinations.slice(0, 5) })) } };
        }
    );

    server.registerTool(
        'get_listing_options',
        {
            title: 'Get processing profiles and return policies',
            description:
                "Gets the shop's processing profiles (readiness_state_id, how long an order takes to prepare) and return policies (return_policy_id) for use in create_listing. Shipping profiles come from list_shop_shipping_profiles.",
            inputSchema: z.object({ shop_id: shopId }),
            outputSchema: z.object({
                processing_profiles: z.array(processingProfileReply).describe('If empty, make one with create_processing_profile.'),
                return_policies: z.array(returnPolicyReply).describe('If empty, the seller can add one in Shop Manager.')
            }),
            annotations: READ
        },
        async args => {
            const shop = await shops.idFor(args.shop_id);
            const [processing, returns] = (await Promise.all([
                api.get(`/shops/${shop}/readiness-state-definitions`, { limit: 100 }),
                api.get(`/shops/${shop}/policies/return`)
            ])) as [{ results: Reply[] }, { results: Reply[] }];
            return {
                structuredContent: {
                    processing_profiles: processing.results.map(profile => processingProfileReply.parse(profile)),
                    return_policies: returns.results.map(policy => returnPolicyReply.parse(policy))
                }
            };
        }
    );

    server.registerTool(
        'create_listing',
        {
            title: 'Create draft listing',
            description:
                "Creates a DRAFT listing in the seller's shop. Buyers cannot see it and Etsy charges nothing until the seller publishes it in Shop Manager, which this server cannot do. For physical items first get IDs from search_categories, list_shop_shipping_profiles and get_listing_options. Afterwards add photos with upload_listing_image. It does not edit existing listings or create variations.",
            inputSchema: z.object({ shop_id: shopId, listing_data: listingInput }),
            outputSchema: listingSummary,
            annotations: CREATE
        },
        async ({ shop_id, listing_data }) => {
            const listing = (await api.postForm(`/shops/${await shops.idFor(shop_id)}/listings`, listing_data, CHECK_DRAFTS)) as Reply;
            return { structuredContent: parseCreated(listingSummary, withPrice(listing), CHECK_DRAFTS) };
        }
    );

    server.registerTool(
        'upload_listing_image',
        {
            title: 'Upload listing photo',
            description: `Uploads one JPEG, PNG or GIF from the server's image folder to a listing. The folder is ${config.imageDir}. The user must put the file there first: this tool cannot fetch URLs, read other folders or use images pasted into the chat. On a listing that is already active, buyers see the photo straight away.`,
            inputSchema: z.object({
                shop_id: shopId,
                listing_id: id().describe('Listing ID from create_listing or get_listings.'),
                file_name: z.string().min(1).describe('File name inside the image folder, such as "mug-front.jpg" or "mugs/front.jpg".'),
                image_name: z.string().min(1).optional().describe('File name to send to Etsy. Defaults to the name of the file.'),
                rank: z.number().int().min(1).max(20).default(1).describe('Position in the gallery. 1 is the main photo. Number several photos 1, 2, 3.'),
                alt_text: z.string().max(500).optional().describe('Description of the photo for people using screen readers.')
            }),
            outputSchema: imageReply.extend({ listing_id: number }),
            annotations: CREATE
        },
        async ({ shop_id, listing_id, file_name, image_name, rank, alt_text }) => {
            const { bytes, mimeType } = await readListingImage(config.imageDir, file_name);
            const form = new FormData();
            form.set('image', new Blob([bytes], { type: mimeType }), image_name ?? path.basename(file_name));
            form.set('rank', String(rank));
            if (alt_text) form.set('alt_text', alt_text);
            const image = await api.postMultipart(`/shops/${await shops.idFor(shop_id)}/listings/${listing_id}/images`, form, CHECK_IMAGES);
            return { structuredContent: parseCreated(imageReply.extend({ listing_id: number }), image, CHECK_IMAGES) };
        }
    );

    server.registerTool(
        'create_shop_shipping_profile',
        {
            title: 'Create shipping profile',
            description:
                'Creates a shipping profile with one destination, using a flat cost and a delivery time in days. Check list_shop_shipping_profiles first and reuse a profile where one fits. Ask the seller for the costs: do not guess them. More destinations, carrier rates and upgrades are set in Shop Manager.',
            inputSchema: z
                .object({
                    shop_id: shopId,
                    title: z.string().min(1).describe('Name the seller will recognise, such as "UK standard".'),
                    origin_country_iso: z.string().length(2).describe('Two-letter code of the country it ships from, such as GB.'),
                    origin_postal_code: z.string().optional().describe('Postal code it ships from. Required for countries that use postal codes.'),
                    destination_country_iso: z.string().length(2).optional().describe('Two-letter code of the country it ships to. Give this or destination_region, not both.'),
                    destination_region: z.enum(['eu', 'non_eu']).optional().describe('"eu" is the European Union. "non_eu" is European countries outside it.'),
                    primary_cost: amount().min(0).describe("Shipping cost of one item, in the shop's currency."),
                    secondary_cost: amount().min(0).describe('Shipping cost of each further item in the same order.'),
                    min_delivery_days: z.number().int().min(1).max(45).describe('Fewest business days in transit after dispatch.'),
                    max_delivery_days: z.number().int().min(1).max(45).describe('Most business days in transit after dispatch.'),
                    min_processing_time: z.number().int().min(1).max(10).optional().describe('Deprecated by Etsy. Use create_processing_profile.'),
                    max_processing_time: z.number().int().min(1).max(10).optional().describe('Deprecated by Etsy. Use create_processing_profile.')
                })
                .refine(data => !data.destination_country_iso !== !data.destination_region, {
                    path: ['destination_country_iso'],
                    message: 'give either destination_country_iso or destination_region, and not both'
                })
                .refine(data => data.min_delivery_days <= data.max_delivery_days, {
                    path: ['max_delivery_days'],
                    message: 'must not be less than min_delivery_days'
                })
                .refine(data => (data.min_processing_time ?? 0) <= (data.max_processing_time ?? Infinity), {
                    path: ['max_processing_time'],
                    message: 'must not be less than min_processing_time'
                }),
            outputSchema: shippingProfileReply,
            annotations: CREATE
        },
        async ({ shop_id, ...profile }) => {
            const created = (await api.postForm(
                `/shops/${await shops.idFor(shop_id)}/shipping-profiles`,
                {
                    ...profile,
                    origin_country_iso: profile.origin_country_iso.toUpperCase(),
                    destination_country_iso: profile.destination_country_iso?.toUpperCase()
                },
                CHECK_SHIPPING
            )) as Reply;
            return { structuredContent: parseCreated(shippingProfileReply, flattenDestinations(created), CHECK_SHIPPING) };
        }
    );

    server.registerTool(
        'create_processing_profile',
        {
            title: 'Create processing profile',
            description:
                'Creates a processing profile, which says how long the seller takes to prepare an order, and returns the readiness_state_id for create_listing. Check get_listing_options first and reuse a profile where one fits.',
            inputSchema: z
                .object({
                    shop_id: shopId,
                    readiness_state: z.enum(['ready_to_ship', 'made_to_order']),
                    min_processing_time: z.number().int().min(1).max(10),
                    max_processing_time: z.number().int().min(1).max(10),
                    processing_time_unit: z.enum(['days', 'weeks']).default('days')
                })
                .refine(data => data.min_processing_time <= data.max_processing_time, {
                    path: ['max_processing_time'],
                    message: 'must not be less than min_processing_time'
                }),
            outputSchema: processingProfileReply,
            annotations: CREATE
        },
        async ({ shop_id, ...profile }) => {
            try {
                const created = await api.postForm(`/shops/${await shops.idFor(shop_id)}/readiness-state-definitions`, profile, CHECK_PROCESSING);
                return { structuredContent: parseCreated(processingProfileReply, created, CHECK_PROCESSING) };
            } catch (error) {
                if (error instanceof EtsyError && error.status === 409) {
                    throw new Error('The shop already has this processing profile. Get its readiness_state_id from get_listing_options.');
                }
                throw error;
            }
        }
    );

    return server;
}

type Reply = Record<string, unknown>;

function message(text: string) {
    return { content: [{ type: 'text' as const, text }] };
}

/** Etsy accepted the write, so an unreadable reply must not look like a plain failure that is safe to repeat. */
function parseCreated<T extends z.ZodType>(schema: T, reply: unknown, ifUnclear: string): z.output<T> {
    const parsed = schema.safeParse(reply);
    if (!parsed.success) throw new Error(`Etsy accepted the request but sent an unexpected reply. ${ifUnclear}`);
    return parsed.data;
}

/** Etsy sends money as { amount: 2599, divisor: 100, currency_code: "GBP" }. */
function money(value: unknown): { amount: number | null; currency_code: unknown } {
    const { amount, divisor, currency_code } = (value ?? {}) as { amount?: number; divisor?: number; currency_code?: string };
    return { amount: amount !== undefined && divisor ? amount / divisor : null, currency_code };
}

function withPrice(listing: Reply): Reply {
    const { amount, currency_code } = money(listing?.price);
    return { ...listing, price: amount, currency_code };
}

function flattenDestinations(profile: Reply): Reply {
    const destinations = (profile?.shipping_profile_destinations ?? []) as Reply[];
    return {
        ...profile,
        destination_count: destinations.length,
        destinations: destinations.map(destination => {
            const primary = money(destination.primary_cost);
            return {
                ...destination,
                primary_cost: primary.amount,
                secondary_cost: money(destination.secondary_cost).amount,
                currency_code: primary.currency_code
            };
        })
    };
}
