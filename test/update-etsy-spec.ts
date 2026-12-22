/**
 * Rebuilds etsy-spec.json: the parts of Etsy's OpenAPI file that the stub checks requests against, without the prose.
 * Run `npm run update-spec` (needs network) and review the diff to see what Etsy changed.
 */
import { writeFileSync } from 'node:fs';

const SOURCE = 'https://www.etsy.com/openapi/generated/oas/3.0.0.json';
const OPERATIONS = [
    'getMe',
    'getShop',
    'findAllActiveListingsByShop',
    'getListingsByShop',
    'getListing',
    'getSellerTaxonomyNodes',
    'getShopShippingProfiles',
    'createShopShippingProfile',
    'getShopReadinessStateDefinitions',
    'createShopReadinessStateDefinition',
    'getShopReturnPolicies',
    'createDraftListing',
    'uploadListingImage'
];
const KEEP = ['type', 'enum', 'minimum', 'maximum', 'nullable', 'format', 'required'];

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`${SOURCE} returned HTTP ${response.status}`);
const oas = (await response.json()) as any;

function slim(schema: any, depth = 0): any {
    if (schema.$ref) schema = oas.components.schemas[schema.$ref.split('/').at(-1)];
    if (schema.oneOf || schema.anyOf || schema.allOf) return { ...slim((schema.oneOf ?? schema.anyOf ?? schema.allOf)[0], depth), nullable: true };
    const kept: any = Object.fromEntries(KEEP.filter(key => schema[key] !== undefined).map(key => [key, schema[key]]));
    if (schema.properties && depth < 6) {
        kept.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, slim(value, depth + 1)]));
    }
    if (schema.items && depth < 6) kept.items = slim(schema.items, depth + 1);
    return kept;
}

const operations: { operationId: string }[] = [];
for (const [path, methods] of Object.entries<any>(oas.paths)) {
    for (const [method, operation] of Object.entries<any>(methods)) {
        if (!OPERATIONS.includes(operation.operationId)) continue;
        const [status, success] = Object.entries<any>(operation.responses).find(([code]) => code.startsWith('2'))!;
        const [contentType, body] = Object.entries<any>(operation.requestBody?.content ?? {})[0] ?? [];
        operations.push({
            operationId: operation.operationId,
            method: method.toUpperCase(),
            path,
            scopes: (operation.security ?? []).flatMap((entry: any) => entry.oauth2 ?? []),
            query: Object.fromEntries(
                (operation.parameters ?? []).filter((p: any) => p.in === 'query').map((p: any) => [p.name, { ...slim(p.schema), required: p.required === true }])
            ),
            ...(body && { body: { contentType, ...slim(body.schema) } }),
            success: { status: Number(status), schema: slim(success.content['application/json'].schema) }
        });
    }
}
const missing = OPERATIONS.filter(id => !operations.some(operation => operation.operationId === id));
if (missing.length > 0) throw new Error(`Etsy no longer documents: ${missing.join(', ')}`);

writeFileSync(new URL('etsy-spec.json', import.meta.url), `{"source":${JSON.stringify(SOURCE)},"operations":[\n${operations.map(operation => JSON.stringify(operation)).join(',\n')}\n]}\n`);
