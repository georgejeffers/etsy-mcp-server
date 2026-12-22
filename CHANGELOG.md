# Changelog

## 2.0.0 (unreleased)

Version 1 did not work: it failed to compile, and its server never answered an MCP client. Version 2 is a rewrite that keeps the tool names and environment variables.

### If you have version 1 in a client configuration

- Node.js 22.18 or newer is required.
- Start the server with `node /path/to/etsy-mcp-server/dist/mcp.js`. Starting it through `npm run dev` or `npm start` prints extra lines to stdout, which MCP clients do not expect.
- `ETSY_CLIENT_SECRET` must be the real shared secret. Etsy now requires it on every request.
- A `.env` file is read from the cloned folder only, not from the folder the client happens to start in.
- Your saved sign-in in `~/.etsy-mcp` still works.

### Added

- `search_categories`, `get_listing_options` and `create_processing_profile`, which provide the IDs that `create_listing` needs.
- `get_listing`, for one listing in full with its photos.
- `get_listings` can list drafts and other states, and returns pages.
- `create_listing` takes tags, materials, return policy, processing profile, weight and dimensions.
- `upload_listing_image` takes a gallery position and alt text.
- Support for MCP protocol 2026-07-28 as well as the 2025 versions.

### Changed

- The license is MIT. Version 1 had no license file, and its README and `package.json` disagreed.
- Tools return short structured results instead of Etsy's full JSON.
- `create_listing` refuses a price with more than two decimals, and a weight or size without its unit.
- `create_listing`: `type` is `physical`, `download` or `both`. `digital` was never valid at Etsy. Physical items need `readiness_state_id`.
- `create_shop_shipping_profile`: `min_delivery_days` and `max_delivery_days` are required, as Etsy demands. The processing times are optional, because Etsy moved them to processing profiles. `destination_region` no longer accepts `none`.
- `authenticate` returns Etsy's own link rather than a local page that redirects to it.
- Log files are written only when `ETSY_MCP_LOG_PATH` is set. Version 1 created a `logs` folder wherever it was started.

### Fixed

- The server starts and answers clients.
- `upload_listing_image` uploads the image. It used to do nothing and report no error. It also refuses files outside the image folder.
- Requests carry the API key in the format Etsy requires, and create requests use form encoding rather than JSON.
- `get_default_shop` reports how the latest sign-in ended, and a sign-in with a wrong shared secret says so in the browser.
- `shop_id` is optional everywhere, as documented.
- `ETSY_MCP_OAUTH_PORT` has an effect.
- A sign-in is no longer lost when a token refresh fails because of the network, when two calls refresh at once, or when several clients share it.
- Signing in works when the token folder cannot be written.
- A busy callback port is reported instead of returning a link that cannot work.
- After a server error or a lost connection, a create request is not repeated, and the message says how to check whether it went through.

### Security

- Parts of authorization codes and PKCE verifiers, and Etsy's replies to failed token requests, are no longer logged.
- The sign-in page no longer inserts text from the URL into its HTML.

### Removed

- `SHIPPING_PROFILE_ID` from the documentation. No version ever read it.
