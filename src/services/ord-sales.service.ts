import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatUnits } from 'viem';

import { NotificationMessage } from '@/models/notification';
import { TwitterService } from '@/services/twitter.service';
import { saleDateSuffix, UtilService } from '@/services/util.service';
import { OrdSessionService } from '@/services/ord-session.service';
import { OrdEscrowService } from '@/services/ord-escrow.service';

interface OrdSale {
  saleId: string;
  txid: string | null;
  inscriptionId: string;
  inscriptionNumber: string;
  inscriptionName: string;
  collection: { slug: string | null } | null;
  sellerAddress: string | null;
  buyerAddress: string | null;
  priceSats: number;
  priceUsd: number | null;
  soldAt: string;
}

interface OrdSalesPage {
  sales: OrdSale[];
  pagination: { hasNext: boolean; nextCursor: string | null };
}

interface SaleCheckpoint {
  time: number;
  idsAtTime: string[];
  backfillBefore: number;
}

export interface OrdBackfillMerge {
  nextTime(): number | undefined;
  publishThrough(time: number): Promise<void>;
}

@Injectable()
export class OrdSalesService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrdSalesService.name);
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private nextReadAt = 0;
  private liveStarted = false;
  /** Every sale read so far, by collection, used to find what a seller paid */
  private readonly history = new Map<string, Map<string, OrdSale>>();

  constructor(
    private readonly twitterSvc: TwitterService,
    private readonly utilSvc: UtilService,
    private readonly sessions: OrdSessionService,
    private readonly escrow: OrdEscrowService,
  ) {}

  onApplicationBootstrap(): void {
    if (!process.env.ORD_COLLECTION_ROUTES) return;

    try {
      const dryRun = process.env.ORD_DRY_RUN !== '0';
      if (!dryRun && process.env.ORD_SYNC_ETH_BACKFILL === '1') return;

      const backfillFrom = process.env.ORD_BACKFILL_FROM;
      const start = backfillFrom ? Date.parse(backfillFrom) : undefined;
      if (backfillFrom && !Number.isFinite(start)) throw new Error('Invalid ORD_BACKFILL_FROM timestamp');
      const routes = this.routes(dryRun);
      if (dryRun) {
        for (const [slug] of routes) void this.preview(slug);
      } else {
        this.startLive(routes, this.stateDir(), start);
      }
    } catch (error) {
      this.logger.error(`ORD.NET setup failed: ${error.message}`);
    }
  }

  private routes(dryRun = false): Array<[string, string]> {
    const entries = Object.entries(JSON.parse(process.env.ORD_COLLECTION_ROUTES || '{}'));
    if (!entries.length || entries.some(([slug, account]) =>
      !/^[a-z0-9_-]+$/.test(slug) || typeof account !== 'string' || !/^[a-z0-9_]+$/i.test(account))) {
      throw new Error('ORD_COLLECTION_ROUTES must map collection slugs to posting accounts');
    }
    const disabled = (process.env.DISABLED_TWITTER_ACCOUNTS ?? '').split(',').map(name => name.trim());
    return (entries as Array<[string, string]>).filter(([slug, account]) => {
      if (!dryRun && !process.env[`${account}_BUFFER_CHANNEL_ID`]) {
        this.logger.error(`ORD.NET route ${slug} requires a Buffer channel for ${account}`);
        return false;
      }
      if (disabled.includes(account)) {
        this.logger.log(`ORD.NET route ${slug} is paused because ${account} is disabled`);
        return false;
      }
      return true;
    });
  }

  private stateDir(): string {
    const dir = process.env.ORD_STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH;
    if (!dir || process.env.TWITTER_ENABLED !== '1') {
      throw new Error('ORD publishing needs persistent storage and TWITTER_ENABLED=1');
    }
    return dir;
  }

  private startLive(routes: Array<[string, string]>, dir: string, start?: number, liveOnly = false): void {
    if (this.liveStarted) return;
    this.liveStarted = true;
    for (const [slug, account] of routes) {
      this.watch(slug, account, join(dir, `ord-sales-${slug}.json`), start, liveOnly);
    }
  }

  async prepareEthBackfill(start: number, end: number): Promise<OrdBackfillMerge> {
    const routes = this.routes();
    if (!routes.length) throw new Error('No active ORD.NET routes for the interleaved backfill');
    const dir = this.stateDir();
    const filename = join(dir, 'ord-eth-backfill.json');
    const state = await this.loadCheckpoint(filename, start, end + 1);
    if (state.time < start) {
      state.time = start;
      state.idsAtTime = [];
      await this.saveCheckpoint(filename, state);
    }

    const pending = new Map<string, { sale: OrdSale; account: string; time: number }>();
    for (const [slug, account] of routes) {
      const sales = await this.readPendingSales(slug, state, end, account);
      for (const [key, sale] of sales) {
        pending.set(key, { sale, account, time: Date.parse(sale.soldAt) });
      }
    }
    const ordered = [...pending].sort((a, b) => a[1].time - b[1].time);
    let index = 0;
    const first = ordered[0]?.[1].time;
    this.logger.log(`ORD.NET merge queued ${ordered.length} sales across ${routes.length} collections` +
      (first == null ? '' : `, first confirmed at ${new Date(first).toISOString()}`));
    this.startLive(routes, dir, end + 1, true);

    return {
      nextTime: () => ordered[index]?.[1].time,
      publishThrough: async time => {
        while (index < ordered.length && ordered[index][1].time <= time) {
          const [key, { sale, account, time: soldAt }] = ordered[index];
          await this.publishSale(sale, account, key, soldAt, filename, state);
          index++;
        }
      },
    };
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private async preview(slug: string): Promise<void> {
    try {
      const page = await this.readSales(slug, undefined, 5);
      const sale = page.sales.find(row => this.isValidSale(row, slug));
      if (!sale) {
        this.logger.log(`ORD.NET dry run: no confirmed sales returned for ${slug}`);
        return;
      }
      const message = await this.buildPost(sale);
      this.logger.log(`ORD.NET dry run for ${slug}\n${message.title}\n\n${message.message}\n\n${message.link}`);
    } catch (error) {
      this.logger.error(`ORD.NET dry run for ${slug} failed: ${error.message}`);
    }
  }

  private watch(slug: string, account: string, filename: string, start?: number, liveOnly = false): void {
    const poll = async () => {
      let delay = 60_000;
      try {
        await this.processSales(slug, account, filename, start, liveOnly);
      } catch (error) {
        this.logger.error(`ORD.NET scan for ${slug} failed: ${error.message}`);
        delay = Math.max(delay, error.retryAfterMs ?? 0);
      } finally {
        if (!this.stopped) {
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            void poll();
          }, delay);
          this.timers.add(timer);
        }
      }
    };
    void poll();
  }

  private async readSales(slug: string, cursor?: string, limit = 100): Promise<OrdSalesPage> {
    const url = new URL('https://ord.net/api/v1/sales');
    url.searchParams.set('collectionSlug', slug);
    url.searchParams.set('limit', String(limit));
    if (cursor) url.searchParams.set('cursor', cursor);

    const request = async (token: string) => {
      const now = Date.now();
      const slot = Math.max(now, this.nextReadAt);
      this.nextReadAt = slot + 2100; // ORD.NET permits 30 trading reads per profile per minute.
      if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
      return fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    };
    const token = await this.sessions.getToken();
    let response = await request(token);
    if (response.status === 401) {
      await response.body?.cancel();
      response = await request(await this.sessions.getToken(token));
      if (response.status === 401) throw new Error('ORD.NET rejected the renewed session');
    }
    if (!response.ok) {
      const error = new Error(`Sales API returned HTTP ${response.status}`);
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        throw Object.assign(error, { retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : 0 });
      }
      throw error;
    }
    const page = await response.json() as OrdSalesPage;
    if (!Array.isArray(page.sales) || typeof page.pagination?.hasNext !== 'boolean') {
      throw new Error('Unexpected ORD.NET sales response');
    }
    return page;
  }

  private async loadCheckpoint(filename: string, start: number, backfillBefore: number): Promise<SaleCheckpoint> {
    try {
      const state = JSON.parse(await readFile(filename, 'utf8')) as SaleCheckpoint;
      if (!Number.isFinite(state.time) || !Number.isFinite(state.backfillBefore) ||
          !Array.isArray(state.idsAtTime) || !state.idsAtTime.every(id => typeof id === 'string')) {
        throw new Error('Invalid ORD.NET checkpoint');
      }
      return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const state = { time: start, idsAtTime: [], backfillBefore };
      await this.saveCheckpoint(filename, state);
      return state;
    }
  }

  private async readPendingSales(slug: string, state: SaleCheckpoint, until = Infinity, account?: string) {
    const sales = new Map<string, OrdSale>();
    const visited = new Set<string>();
    let cursor: string | undefined;
    while (!this.stopped) {
      const page = await this.readSales(slug, cursor);
      for (const sale of page.sales) {
        if (!this.isValidSale(sale, slug)) continue;
        const time = Date.parse(sale.soldAt);
        const key = account ? `${account}:${this.saleKey(sale)}` : this.saleKey(sale);
        if (time <= until && (time > state.time || (time === state.time && !state.idsAtTime.includes(key)))) {
          sales.set(key, sale);
        }
      }

      if (!page.pagination.hasNext || page.sales.some(sale => Date.parse(sale.soldAt) < state.time)) break;
      const next = page.pagination.nextCursor;
      if (!next || visited.has(next)) throw new Error('ORD.NET returned an invalid sales cursor');
      visited.add(next);
      cursor = next;
    }
    return sales;
  }

  private async processSales(slug: string, account: string, filename: string, start?: number, liveOnly = false): Promise<void> {
    const now = Date.now();
    const state = await this.loadCheckpoint(filename, start ?? now, liveOnly ? start ?? now : now);
    const sales = await this.readPendingSales(slug, state);
    const ordered = [...sales].sort((a, b) => Date.parse(a[1].soldAt) - Date.parse(b[1].soldAt));
    for (const [key, sale] of ordered) {
      if (this.stopped) return;
      const time = Date.parse(sale.soldAt);
      await this.publishSale(sale, account, key, time, filename, state);
    }
  }

  private async publishSale(
    sale: OrdSale, account: string, key: string, time: number, filename: string, state: SaleCheckpoint,
  ): Promise<void> {
    await this.twitterSvc.sendTweet(await this.buildPost(sale), account, { paced: time < state.backfillBefore });
    state.idsAtTime = time === state.time ? [...state.idsAtTime, key] : [key];
    state.time = time;
    await this.saveCheckpoint(filename, state);
  }

  private async saveCheckpoint(filename: string, state: SaleCheckpoint): Promise<void> {
    await writeFile(`${filename}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${filename}.tmp`, filename);
  }

  private isValidSale(sale: OrdSale, slug: string): boolean {
    return sale?.collection?.slug?.toLowerCase() === slug &&
      /^[a-f0-9]{64}i\d+$/i.test(sale.inscriptionId) &&
      /^-?\d+$/.test(sale.inscriptionNumber) &&
      Number.isSafeInteger(sale.priceSats) && sale.priceSats > 0 &&
      Number.isFinite(Date.parse(sale.soldAt)) &&
      Boolean(sale.txid || sale.saleId);
  }

  private saleKey(sale: OrdSale): string {
    return sale.txid ? `${sale.txid.toLowerCase()}:${sale.inscriptionId.toLowerCase()}` : `sale:${sale.saleId}`;
  }

  private async buildPost(sale: OrdSale): Promise<NotificationMessage> {
    const [buyer, cost] = await Promise.all([
      this.escrow.resolveBuyer(sale.txid, sale.buyerAddress),
      this.findSellerCost(sale),
    ]);
    return this.formatSale({ ...sale, buyerAddress: buyer ?? sale.buyerAddress }, cost);
  }

  /**
   * What the seller paid, in sats: the price of the item's previous sale, if it went to this seller.
   * Null when there was no earlier sale (a mint) or the item reached the seller another way.
   */
  private async findSellerCost(sale: OrdSale): Promise<number | null> {
    const slug = sale.collection?.slug?.toLowerCase();
    if (!slug || !sale.sellerAddress) return null;
    try {
      const history = await this.loadHistory(slug, sale);
      const soldAt = Date.parse(sale.soldAt);
      const key = this.saleKey(sale);
      const earlier = [...history]
        .filter(([otherKey, other]) => otherKey !== key &&
          other.inscriptionId.toLowerCase() === sale.inscriptionId.toLowerCase() &&
          Date.parse(other.soldAt) <= soldAt)
        .map(([, other]) => other);
      // Sales in one block share a timestamp, so check every sale at the latest earlier time
      const latest = Math.max(...earlier.map(other => Date.parse(other.soldAt)));
      for (const previous of earlier.filter(other => Date.parse(other.soldAt) === latest)) {
        const buyer = await this.escrow.resolveBuyer(previous.txid, previous.buyerAddress);
        if (buyer?.toLowerCase() === sale.sellerAddress.toLowerCase()) return previous.priceSats;
      }
    } catch (error) {
      this.logger.warn(`Could not work out the seller's cost for ${sale.inscriptionId}: ${error.message}`);
    }
    return null;
  }

  /** Reads the collection's full sale history once, then only the pages newer than what it has. */
  private async loadHistory(slug: string, sale: OrdSale): Promise<Map<string, OrdSale>> {
    const known = this.history.get(slug);
    if (known?.has(this.saleKey(sale))) return known;

    const fresh = new Map<string, OrdSale>();
    const visited = new Set<string>();
    let cursor: string | undefined;
    while (!this.stopped) {
      const page = await this.readSales(slug, cursor);
      const valid = page.sales.filter(row => this.isValidSale(row, slug));
      for (const row of valid) fresh.set(this.saleKey(row), row);
      if (!page.pagination.hasNext || valid.some(row => known?.has(this.saleKey(row)))) break;
      const next = page.pagination.nextCursor;
      if (!next || visited.has(next)) throw new Error('ORD.NET returned an invalid sales cursor');
      visited.add(next);
      cursor = next;
    }
    if (this.stopped) throw new Error('shutting down');
    const merged = new Map([...(known ?? []), ...fresh]);
    this.history.set(slug, merged);
    return merged;
  }

  private formatSale(sale: OrdSale, cost: number | null): NotificationMessage {
    const name = sale.inscriptionName?.replace(/\s+/g, ' ').trim() || `Inscription #${sale.inscriptionNumber}`;
    const price = formatUnits(BigInt(sale.priceSats), 8);
    const usd = Number.isFinite(sale.priceUsd) && sale.priceUsd >= 0
      ? ` ($${this.utilSvc.formatUsd(sale.priceUsd)})`
      : '';
    const date = saleDateSuffix(Date.parse(sale.soldAt));
    const address = (value: string | null) => value
      ? value.length > 14 ? `${value.slice(0, 6)}...${value.slice(-4)}` : value
      : 'Unknown';
    const costLines = cost == null ? '' : this.formatCost(sale.priceSats, cost);

    return {
      title: `${[...name].slice(0, 56).join('')} was flipped`,
      message: `From: ${address(sale.sellerAddress)}\nTo: ${address(sale.buyerAddress)}\n\nFor: ${price} BTC${usd}${date}${costLines}`,
      link: `https://ord.net/inscription/${sale.inscriptionNumber}`,
      filename: `${sale.inscriptionId}.png`,
    };
  }

  private formatCost(price: number, cost: number): string {
    const profit = price - cost;
    const sign = profit > 0 ? '+' : profit < 0 ? '-' : '';
    const btc = (sats: number) => `${formatUnits(BigInt(Math.abs(sats)), 8)} BTC`;
    return `\nP&L: ${sign}${btc(profit)} (${sign}${this.utilSvc.formatPercent(profit / cost * 100)}%)` +
      `\nPaid: ${btc(cost)}`;
  }
}
