import { accountOf } from './auth.ts';
import type { EtsyApi } from './etsyApi.ts';
import type { TokenStore } from './tokenStore.ts';

export interface Shop {
    shop_id: number;
    shop_name: string;
}

/** Remembers which shop to use when a tool call names none. An Etsy account has at most one. */
export class Shops {
    readonly #api: EtsyApi;
    readonly #store: TokenStore;

    constructor(api: EtsyApi, store: TokenStore) {
        this.#api = api;
        this.#store = store;
    }

    saved(): Shop | undefined {
        const { shop_id, shop_name } = this.#store.load() ?? {};
        return shop_id ? { shop_id, shop_name: shop_name ?? '' } : undefined;
    }

    /** Looks up the signed-in seller's shop and saves it. Returns undefined when the account has no shop. */
    async lookUp(): Promise<Shop | undefined> {
        const me = (await this.#api.get('/users/me')) as { user_id: number; shop_id?: number | null };
        if (!me.shop_id) return undefined;
        const { shop_name } = (await this.#api.get(`/shops/${me.shop_id}`)) as { shop_name: string };
        const shop = { shop_id: me.shop_id, shop_name };
        // Someone may have signed in to another account since the first request.
        await this.#store.exclusively(async () => {
            const tokens = this.#store.load();
            if (!tokens || accountOf(tokens) !== me.user_id) {
                throw new Error('The signed-in Etsy account changed during this request, so nothing was saved. Try again.');
            }
            this.#store.save({ ...tokens, ...shop });
        });
        return shop;
    }

    async idFor(requested: number | undefined): Promise<number> {
        const shop = requested ?? this.saved()?.shop_id ?? (await this.lookUp())?.shop_id;
        if (!shop) throw new Error('The signed-in Etsy account has no shop. Pass a shop_id, or sign in as the shop owner with authenticate.');
        return shop;
    }
}
