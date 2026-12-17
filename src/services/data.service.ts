import { InscriptionAPIResponse } from '@/models/inscription';
import { Injectable, OnModuleInit } from '@nestjs/common';
import sharp from 'sharp';

import { config } from 'dotenv';
config();

/** Mingo Mart's official site. Item pages are <MINGO_MART_URL>/details/<hashId>. */
export const MINGO_MART_URL = 'https://mingomart.net';
/** Also accepts the old mingomart.nakamingos.io links, e.g. in saved replay posts */
export const MINGO_MART_ITEM_LINK = /^https:\/\/(?:mingomart\.net|mingomart\.nakamingos\.io)\/details\/(0x[a-f0-9]{64})(?:\?r=[1-9]\d*)?$/i;
const OPEN_GRAPH_IMAGE = /<meta\s+(?:name|property)="og:image"\s+content="([^"]+)"/i;
const TWITTER_IMAGE = /<meta\s+(?:name|property)="twitter:image"\s+content="([^"]+)"/i;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

/**
 * Service for fetching Ethscription data from the Ethscriptions API
 */
@Injectable()
export class DataService implements OnModuleInit {

  /** Current ETH/USD price */
  public usdPrice = 0;

  /** Coinbase hourly closes, keyed by the hour's unix timestamp */
  private readonly hourlyUsdPrices = new Map<number, number>();

  async onModuleInit() {
    // Fetch USD price every 10 minutes
    this.fetchUSDPrice().then(price => {
      this.usdPrice = price;
      setInterval(async () => {
        this.usdPrice = await this.fetchUSDPrice();
      }, 1000 * 60 * 10);
    });
  }

  /**
   * Fetches current ETH/USD price from CoinGecko API
   * @returns Current ETH price in USD
   */
  async fetchUSDPrice(): Promise<number> {
    const url = `https://api.coingecko.com/api/v3/simple/price`;

    const params = new URLSearchParams({
      ids: 'ethereum',
      vs_currencies: 'usd',
    });

    try {
      const response = await fetch(`${url}?${params}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return data.ethereum.usd;
    } catch (error) {
      console.log(error);
      return 0;
    }
  }

  /**
   * Fetches inscription data for a given hash ID from the Ethscriptions API
   * 
   * @param hashId - The hash ID of the inscription to fetch
   * @returns The inscription data if found, undefined otherwise
   */
  async fetchInscriptionByHashId(hashId: string): Promise<InscriptionAPIResponse | undefined> {
    const ethscriptionsApiBaseUrl = process.env.ETHSCRIPTIONS_API_BASE_URL || 'https://api.ethscriptions.com/v2';
    const url = `${ethscriptionsApiBaseUrl}/ethscriptions/${hashId}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Ethscriptions API request failed (HTTP ${response.status})`);
    const data = await response.json();
    return data?.result;
  }

  /**
   * ETH/USD price when a sale happened: the current price for sales in the last hour,
   * otherwise Coinbase's hourly close for that hour. Returns 0 when unknown.
   */
  async getUsdPriceAt(unixTimestampSeconds: number): Promise<number> {
    if (Date.now() / 1000 - unixTimestampSeconds < 3600 && this.usdPrice > 0) return this.usdPrice;

    const hour = Math.floor(unixTimestampSeconds / 3600) * 3600;
    const cached = this.hourlyUsdPrices.get(hour);
    if (cached) return cached;

    try {
      const params = new URLSearchParams({
        granularity: '3600',
        start: new Date(hour * 1000).toISOString(),
        end: new Date((hour + 3600) * 1000).toISOString(),
      });
      const response = await fetch(`https://api.exchange.coinbase.com/products/ETH-USD/candles?${params}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      // Each candle is [time, low, high, open, close, volume]
      const candles: number[][] = await response.json();
      const close = candles.find(candle => candle[0] === hour)?.[4];
      if (!close) return 0;
      this.hourlyUsdPrices.set(hour, close);
      return close;
    } catch (error) {
      console.log(`Failed to fetch the ETH/USD price for ${hour}: ${error.message}`);
      return 0;
    }
  }

  /**
   * Downloads Mingo Mart's 1200x630 card for an ethscription, or null when it has none.
   */
  async fetchMingoMartCard(hashId: string): Promise<Buffer | null> {
    try {
      const page = await fetch(`https://relay.mingomart.net/cards/ethscription/${hashId}`, {
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
      });
      if (!page.ok) throw new Error(`card page HTTP ${page.status}`);
      const url = (await page.text()).match(OPEN_GRAPH_IMAGE)?.[1];
      const original = await this.downloadMingoMartPng(url, `details-${hashId}.png`, AbortSignal.timeout(12_000));
      return original ? await this.prepareMingoMartCard(original) : null;
    } catch (error) {
      console.log(`Failed to fetch the Mingo Mart card for ${hashId}: ${error.message}`);
      return null;
    }
  }

  /** Gives Mingo Mart time to render its X card before the first crawl triggered by a post. */
  async warmMingoMartPreview(link: string): Promise<boolean> {
    const hashId = link.match(MINGO_MART_ITEM_LINK)?.[1].toLowerCase();
    if (!hashId) return false;

    const signal = AbortSignal.timeout(10_000);
    const headers = { 'user-agent': 'Twitterbot/1.0' };
    try {
      const page = await fetch(link, { signal, headers, redirect: 'error' });
      if (!page.ok) throw new Error(`card page HTTP ${page.status}`);
      const html = await page.text();
      const url = html.match(TWITTER_IMAGE)?.[1] ?? html.match(OPEN_GRAPH_IMAGE)?.[1];
      const png = await this.downloadMingoMartPng(url, `details-${hashId}-x.png`, signal, headers);
      if (!png?.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new Error('item preview image is missing or invalid');
      }
      console.log(`Mingo Mart X preview ready for ${hashId}`);
      return true;
    } catch (error) {
      console.warn(`Mingo Mart X preview unavailable for ${hashId}: ${error.message}`);
      return false;
    }
  }

  private async downloadMingoMartPng(
    url: string | undefined,
    filename: string,
    signal: AbortSignal,
    headers?: HeadersInit,
  ): Promise<Buffer | null> {
    if (!url) return null;
    const imageUrl = new URL(url.replace(/&amp;/g, '&'));
    if (imageUrl.origin !== 'https://oafirqjkcmgmjononxiy.supabase.co' ||
        imageUrl.pathname !== `/storage/v1/object/public/static/cards/${filename}`) return null;

    const image = await fetch(imageUrl, { signal, headers, redirect: 'error' });
    if (!image.ok || image.headers.get('content-type')?.split(';')[0] !== 'image/png') {
      throw new Error(`card PNG unavailable (HTTP ${image.status})`);
    }
    return Buffer.from(await image.arrayBuffer());
  }

  private async prepareMingoMartCard(original: Buffer): Promise<Buffer> {
    // X may preserve indexed PNGs. Keep the original if indexing changes any pixels.
    const image = sharp(original);
    const indexed = await image.clone().png({ palette: true, colours: 256, dither: 0 }).toBuffer();
    const [sourcePixels, indexedPixels] = await Promise.all([
      image.ensureAlpha().raw().toBuffer(),
      sharp(indexed).ensureAlpha().raw().toBuffer(),
    ]);
    return sourcePixels.equals(indexedPixels) ? indexed : original;
  }
}
