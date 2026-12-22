# Etsy MCP server

An MCP server that lets an AI assistant work in your own Etsy shop. Claude, Cursor or any other [Model Context Protocol](https://modelcontextprotocol.io) client can read your shop and listings, and create draft listings with photos, prices, tags, shipping and return settings.

It is for Etsy sellers who can register their own Etsy app. New listings are always **drafts**: nothing is published until you publish it in Etsy's Shop Manager.

> The term 'Etsy' is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.

## What it can and cannot do

| It can | It cannot |
| --- | --- |
| Read shop details, including total sales and the past year's reviews | Read orders, buyers, messages or revenue |
| List active, draft, inactive, expired and sold-out listings | Search the Etsy marketplace |
| Create a draft listing and upload photos to it | Publish, edit, renew or delete listings |
| Find the right Etsy category | Add variations, personalisation or digital files |
| List and create shipping and processing profiles | Create return policies or EU product safety (GPSR) details |

Etsy's own [developer MCP server](https://developers.etsy.com/documentation/mcp_server/devmcpserver) is a different thing: it answers questions about Etsy's API documentation and does not connect to a shop.

## Set up

You need [Node.js](https://nodejs.org) 22.18 or newer and git.

### 1. Create an Etsy app

1. Go to [Your Apps](https://www.etsy.com/developers/your-apps) and choose **Create a seller app**. Etsy says eligible sellers are approved within minutes.
2. Add this callback URL to the app, exactly as written: `http://localhost:3003/oauth/callback`
3. Copy the app's **keystring** and **shared secret**.

### 2. Install the server

```bash
git clone https://github.com/georgejeffers/etsy-mcp-server.git
cd etsy-mcp-server
npm ci
pwd
```

`npm ci` also builds the server. `pwd` prints the folder to use in the next step.

### 3. Add it to your MCP client

For Claude Desktop (`claude_desktop_config.json`), Cursor (`~/.cursor/mcp.json`) and other clients that use the same format:

```json
{
  "mcpServers": {
    "etsy": {
      "command": "node",
      "args": ["/path/to/etsy-mcp-server/dist/mcp.js"],
      "env": {
        "ETSY_API_KEY": "your_keystring",
        "ETSY_CLIENT_SECRET": "your_shared_secret",
        "ETSY_IMAGE_SOURCE_DIR": "/path/to/your/product-photos"
      }
    }
  }
}
```

For Claude Code:

```bash
claude mcp add etsy \
  -e ETSY_API_KEY=your_keystring \
  -e ETSY_CLIENT_SECRET=your_shared_secret \
  -e ETSY_IMAGE_SOURCE_DIR=/path/to/your/product-photos \
  -- node /path/to/etsy-mcp-server/dist/mcp.js
```

To skip the clone, let npx fetch and build it from GitHub. Use this in place of `command` and `args`:

```json
{
  "command": "npx",
  "args": ["-y", "--allow-git=root", "github:georgejeffers/etsy-mcp-server"]
}
```

npm 12 refuses to install from GitHub without `--allow-git=root`. The server is not published to npm, so `npx etsy-mcp-server` without `github:` does not work.

### 4. Sign in

Ask your assistant to "connect my Etsy shop". It gives you a link. Open it in a browser on the same computer, approve access, and tell the assistant you are done. The server asks Etsy for four permissions: read and write listings, and read and write shop settings. It does not ask for access to orders, buyers or addresses, or for permission to delete listings.

## Example prompts

- "How many active listings do I have, and which drafts are unfinished?"
- "Create a draft for a hand-thrown stoneware mug, 350 ml, $26, 4 in stock, made to order. Use my usual shipping."
- "Add mug-front.jpg and mug-side.jpg to that draft, front first, with alt text."
- "Copy the tags and materials from my best mug listing into a new draft for the blue version."
- "Which Etsy category fits a printable wall calendar?"

`create_listing` returns what Etsy saved. This is real output from the test shop in this repository:

```json
{"listing_id":5000,"title":"Stoneware mug, 350 ml","state":"draft","price":25.99,"currency_code":"USD","quantity":4,"url":"https://www.etsy.com/listing/5000"}
```

## Tools

| Tool | What it does |
| --- | --- |
| `authenticate` | Returns a link for signing in to Etsy |
| `get_default_shop` | Shows which shop the other tools use, and whether the latest sign-in worked |
| `set_default_shop` | Looks up your shop again and saves it as the default |
| `get_shop_details` | Shop profile: name, currency, location, listing count, total sales, reviews from the past year |
| `get_listings` | Listings in one state, a page at a time |
| `get_listing` | One listing in full, with tags, profile IDs and photos |
| `search_categories` | Finds the `taxonomy_id` for a kind of product |
| `list_shop_shipping_profiles` | Shipping profiles with destinations and costs |
| `get_listing_options` | Processing profiles and return policies |
| `create_listing` | Creates a **draft** listing |
| `upload_listing_image` | Uploads a photo from your image folder to a listing |
| `create_shop_shipping_profile` | Creates a shipping profile with one destination |
| `create_processing_profile` | Creates a processing profile (how long you take to prepare an order) |

Uploading a photo to a listing that is already active changes it for buyers straight away.

## Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `ETSY_API_KEY` | Yes | Your Etsy app's keystring |
| `ETSY_CLIENT_SECRET` | Yes | Your Etsy app's shared secret |
| `ETSY_IMAGE_SOURCE_DIR` | For photos | Folder that `upload_listing_image` reads. Nothing outside it can be read. Defaults to `public/uploads/listing_images` in the clone |
| `ETSY_MCP_OAUTH_PORT` | No | Local port for the sign-in callback. Defaults to `3003` |
| `ETSY_MCP_REDIRECT_URI` | No | Full callback URL, if you use a different path or an https tunnel. Must match your Etsy app |
| `ETSY_MCP_HOST` | No | Address the callback listens on. Defaults to `localhost`. Set `0.0.0.0` only inside a container |
| `ETSY_MCP_TOKEN_PATH` | No | Folder for the saved sign-in. Defaults to `~/.etsy-mcp` |
| `ETSY_MCP_LOG_PATH` | No | Folder for a log file. Without it, logs go only to stderr |

You can put these in a `.env` file in the cloned folder instead (`cp .env.example .env`). Values from your MCP client win.

## Your data

- The server talks only to Etsy. It has no telemetry.
- Your sign-in is stored in `~/.etsy-mcp/tokens.json`, readable only by your user account and **not encrypted**. Delete that file to sign out on this computer.
- Tokens, codes and secrets are not written to logs or shown to the assistant. What the tools return, such as listing text, does go to your assistant.
- The sign-in callback listens only while a sign-in is waiting, for at most 10 minutes.

## Troubleshooting

**Etsy says the redirect URI is not permitted.** The callback URL on your Etsy app must match exactly, including `http`, the port and the lack of a trailing slash. The `authenticate` tool prints the one it uses. Etsy's [authentication guide](https://developers.etsy.com/documentation/essentials/authentication) asks for https, while its [quick start](https://developers.etsy.com/documentation/tutorials/quickstart) uses `http://localhost:3003`. If Etsy refuses the localhost address for your app, point an https tunnel at port 3003 and set `ETSY_MCP_REDIRECT_URI` to the tunnel's callback URL.

**"Port 3003 is already in use".** Close the other program, or set `ETSY_MCP_OAUTH_PORT` and register the new callback URL on your Etsy app.

**"Not connected yet" in the browser, or HTTP 401 or 403 on every call.** Check that `ETSY_API_KEY` is the keystring and `ETSY_CLIENT_SECRET` is the shared secret, then restart the server. Etsy requires both on every request. Signing in again does not fix a wrong secret.

**HTTP 403 on some calls.** The shop is not yours, or a permission was not approved. A seller app can reach only its owner's shop. Sign in again and approve everything.

**"There is no file ... in the image folder".** Put the photo in `ETSY_IMAGE_SOURCE_DIR`. Images pasted into a chat cannot be uploaded.

**The client cannot start the server.** Run `node /path/to/etsy-mcp-server/dist/mcp.js` in a terminal. It should print `Ready on stdio.` and wait. If `dist` is missing, run `npm ci` in the clone.

**A draft shows no processing profile.** Etsy reports it for active listings only. Check it in Shop Manager.

**A shop with more than 12,000 listings in one state.** Etsy does not page past offset 12,000, so the rest cannot be listed. The result says so.

## Questions

**Can it publish a listing by mistake?** No. Etsy's create endpoint makes a draft, and the server has no tool that changes a listing's state.

**Does creating a draft cost anything?** Etsy charges its listing fee when a listing is published, not for a draft.

**Can I use it for several shops?** One sign-in covers one Etsy account. To keep two accounts connected, add the server twice with different `ETSY_MCP_TOKEN_PATH` folders.

**Does it work with ChatGPT or other remote clients?** It runs on your computer over stdio, so it needs a client that can start local MCP servers.

## Development

```bash
npm ci
npm run typecheck
npm test
```

The tests run the built server with the official MCP client, over both the 2025 and 2026-07-28 protocol versions. They use a local stand-in for Etsy that checks requests against [Etsy's OpenAPI file](https://www.etsy.com/openapi/generated/oas/3.0.0.json). No test calls Etsy. `npm run update-spec` refreshes the local extract of that file.

Version 2 has not yet been run against a live Etsy shop. If something behaves differently there, please [open an issue](https://github.com/georgejeffers/etsy-mcp-server/issues).

## License

`package.json` declares ISC. The repository does not contain a license file yet.

## Sponsors

- [Resold](https://resold.app/)
- [Vinta](https://vinta.app/)
- [House Illustrator](https://houseillustrator.com/)
- [GitClip](https://gitclip.io/#buy-now)
