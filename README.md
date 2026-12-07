# Ethscriptions Sales Bot

A NestJS-based bot that monitors Ethereum blockchain events for Ethscription sales across multiple marketplaces, generates notification images, and posts updates to Twitter.

## Features

👍 **Multi-Marketplace Monitoring**: Tracks sales across major Ethscription marketplaces including:
- Ethscriptions.com
- MemeScribe
- Etch Market
- EtherPhunks Market
- ittybits Marketplace

👍 **Dynamic Image Generation**: Creates custom notification images for sales featuring:
- Collection branding
- Item preview
- Sale details
- Configurable layouts

👍 **Twitter Integration**: Automatically posts sale notifications to Twitter with:
- Custom formatted messages
- Generated images
- Transaction links
- Price in ETH and USD

👍 **Real-time Price Data**: Maintains current ETH/USD price through CoinGecko API

### Example Notifications

Here are some examples of generated sale notifications:

`(with CARD_GEN_ENABLED=1 and CARD_GEN_ENABLED=0)`

<div style="display: flex; align-items: flex-start; gap: 20px;">
  <img src="./src/assets/examples/Screenshot 2025-01-10 at 2.13.07 PM.png" width="300" alt="Marketplace 1 Example">
  <img src="./src/assets/examples/Screenshot 2025-01-10 at 2.16.21 PM.png" width="300" alt="Marketplace 2 Example">
</div>

## Prerequisites

- Node.js
- Yarn
- Ethereum RPC endpoint
- Twitter account credentials (if using Twitter integration)

## Installation

Choose your preferred package manager:

```bash
# Using yarn
yarn install

# Using npm
npm install

# Using pnpm
pnpm install
```

## Configuration

Create a `.env` file based on the provided `.env.example` file.

## Running the App

```bash
# Development mode
yarn start
# or
npm run start
# or
pnpm start

# Watch mode
yarn start:dev
# or
npm run start:dev
# or
pnpm start:dev

# Production mode
yarn start:prod
# or
npm run start:prod
# or
pnpm start:prod
```

## Adding New Collections

Add collection metadata JSON URLs to `src/constants/collections.ts`:

```typescript
export const collections = [
  "https://raw.githubusercontent.com/example/collection/main/metadata.json"
];
```

Collection metadata should follow either the standard format, Ethereum Phunks Market metadata format or Emblem Vault format.

## Market Configuration

Markets are configured in `src/constants/markets.ts`. Each market definition includes:
- Marketplace name and URL
- Contract address
- Event signatures and parameter mapping

## Architecture

- **Services**
  - `AppService`: Main application logic and event handling
  - `EvmService`: EVM interaction
  - `ImageService`: Sale notification image generation
  - `TwitterService`: Eliza Twitter integration
  - `CollectionService`: Collection metadata management
  - `DataService`: External data fetching (prices, etc.)
  - `UtilService`: Shared utility functions

## License

[Creative Commons Zero](LICENSE)

## Contributing

1. Fork the repository
2. Create your feature branch
3. Commit your changes
4. Push to the branch
5. Create a new Pull Request

### Twitter Integration

This project uses [agent-twitter-client](https://github.com/elizaOS/agent-twitter-client) (Eliza) for Twitter automation. This client allows posting to Twitter without requiring API keys, making it easier to set up and maintain.

Because X/Twitter now puts more of the login flow behind Cloudflare, long-idle cookie files can expire and automated re-login may get blocked. The bot now supports loading fresh authenticated cookies from `TWITTER_COOKIES_JSON`, `TWITTER_COOKIES_BASE64`, or per-account variants such as `Nakamingos_COOKIES_BASE64`. If media upload is blocked, set `TWITTER_TEXT_ONLY_FALLBACK=1` to retry the post without an image instead of dropping the notification entirely.

For a Railway backfill, attach a persistent volume to the service and set `BACKFILL_RANGE` to the inclusive start and end blocks. Keep the same range while resuming so the worker can use its saved checkpoint. The backfill stops at a failed query or sale and resumes on restart. Railway uses `BACKFILL_RANGE` for historical posting, leaving the `TEST_WITH_*` settings for local runs.

Historical posts include the sale's block date and time in Eastern time. The first historical post and each subsequent one wait a random 60–120 minutes by default. `POST_INTERVAL_MS` sets the base interval and `POST_INTERVAL_JITTER_MS` sets the variation. Live notices can post while the historical queue waits. X requests are serialized across accounts.

If an account is temporarily challenged or under trust restrictions, set `DISABLED_TWITTER_ACCOUNTS` to a comma-separated list such as `ittybits_bot` so the bot can continue processing other collections without attempting to post from that account.

### Bitcoin Ordinals

Configure `ORD_COLLECTION_ROUTES` as a JSON object mapping ORD.NET collection slugs to the bot's Buffer posting accounts, for example `{"pizza-comrades":"NoMoreLabsSales"}`.

For automatic renewal, configure `ORD_ORDINALS_ADDRESS`, `ORD_PAYMENT_ADDRESS`, and `ORD_ORDINALS_WIF`. Set `ORD_PAYMENT_WIF` when the payment address uses a separate key. The WIFs are compressed Bitcoin mainnet private keys. Use a dedicated API wallet and store the WIFs as secrets. The payment address needs at least 0.001 BTC confirmed for ORD.NET to issue a token. The worker signs ORD.NET login challenges and renews its in-memory session before expiry or after a rejected read. It does not construct or submit Bitcoin transactions. For an externally renewed session, set `ORD_SESSION_TOKEN_FILE`, or use `ORD_SESSION_TOKEN` for a one-off test. These manual settings take precedence over wallet credentials.

The default dry run prints one formatted confirmed sale per collection and makes no Buffer requests. Set `ORD_DRY_RUN=0` to enable publishing and make sure the account has a Buffer channel configured. Posting uses the existing account pacing and the public ORD.NET item link.

Publishing stores a checkpoint per collection on Railway's persistent volume. For local runs, `ORD_STATE_DIR` can point to an existing writable directory. A new collection starts with sales confirmed since startup. Set `ORD_BACKFILL_FROM` to an ISO 8601 timestamp before creating the first checkpoint to include historical sales. The worker processes each collection oldest first.

With `ORD_SYNC_ETH_BACKFILL=1` and a configured `BACKFILL_RANGE`, the main Ethereum backfill inserts Ordinals sales for the same posting account by their Bitcoin confirmation times, starting at its current Ethereum checkpoint. The merged backfill stores Ordinals progress separately on the volume. Ordinals sales after the Ethereum range's end time are handled by the live watcher.
