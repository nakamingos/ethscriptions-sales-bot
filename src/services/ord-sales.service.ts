import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatUnits } from 'viem';

import { NotificationMessage } from '@/models/notification';
import { TwitterService } from '@/services/twitter.service';
import { UtilService } from '@/services/util.service';
import { OrdSessionService } from '@/services/ord-session.service';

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

@Injectable()
export class OrdSalesService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrdSalesService.name);
  private readonly dateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'America/Detroit',
  });

  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private nextReadAt = 0;

  constructor(
    private readonly twitterSvc: TwitterService,
    private readonly utilSvc: UtilService,
    private readonly sessions: OrdSessionService,
  ) {}

  onApplicationBootstrap(): void {
    const routes = process.env.ORD_COLLECTION_ROUTES;
    if (!routes) return;

    try {
      const entries = Object.entries(JSON.parse(routes));
      if (!entries.length || entries.some(([slug, account]) =>
        !/^[a-z0-9_-]+$/.test(slug) || typeof account !== 'string' || !/^[a-z0-9_]+$/i.test(account))) {
        throw new Error('ORD_COLLECTION_ROUTES must map collection slugs to posting accounts');
      }

      const dryRun = process.env.ORD_DRY_RUN !== '0';
      const stateDir = process.env.ORD_STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH;
      const backfillFrom = process.env.ORD_BACKFILL_FROM;
      const start = backfillFrom ? Date.parse(backfillFrom) : undefined;
      if (backfillFrom && !Number.isFinite(start)) throw new Error('Invalid ORD_BACKFILL_FROM timestamp');
      if (!dryRun && (!stateDir || process.env.TWITTER_ENABLED !== '1')) {
        throw new Error('ORD publishing needs persistent storage and TWITTER_ENABLED=1');
      }

      for (const [slug, accountName] of entries) {
        const account = accountName as string;
        if (!dryRun && !process.env[`${account}_BUFFER_CHANNEL_ID`]) {
          this.logger.error(`ORD.NET route ${slug} requires a Buffer channel for ${account}`);
          continue;
        }
        if ((process.env.DISABLED_TWITTER_ACCOUNTS ?? '').split(',').some(name => name.trim() === account)) {
          this.logger.log(`ORD.NET route ${slug} is paused because ${account} is disabled`);
          continue;
        }
        if (dryRun) {
          void this.preview(slug);
        } else {
          this.watch(slug, account, join(stateDir, `ord-sales-${slug}.json`), start);
        }
      }
    } catch (error) {
      this.logger.error(`ORD.NET setup failed: ${error.message}`);
    }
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
      const message = this.formatSale(sale);
      this.logger.log(`ORD.NET dry run for ${slug}\n${message.title}\n\n${message.message}\n\n${message.link}`);
    } catch (error) {
      this.logger.error(`ORD.NET dry run for ${slug} failed: ${error.message}`);
    }
  }

  private watch(slug: string, account: string, filename: string, start?: number): void {
    const poll = async () => {
      let delay = 60_000;
      try {
        await this.processSales(slug, account, filename, start);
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

  private async processSales(slug: string, account: string, filename: string, start?: number): Promise<void> {
    let state: SaleCheckpoint;
    try {
      state = JSON.parse(await readFile(filename, 'utf8')) as SaleCheckpoint;
      if (!Number.isFinite(state.time) || !Number.isFinite(state.backfillBefore) ||
          !Array.isArray(state.idsAtTime) || !state.idsAtTime.every(id => typeof id === 'string')) {
        throw new Error('Invalid ORD.NET checkpoint');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const now = Date.now();
      state = { time: start ?? now, idsAtTime: [], backfillBefore: now };
      await this.saveCheckpoint(filename, state);
    }

    const sales = new Map<string, OrdSale>();
    const visited = new Set<string>();
    let cursor: string | undefined;
    while (!this.stopped) {
      const page = await this.readSales(slug, cursor);
      for (const sale of page.sales) {
        if (!this.isValidSale(sale, slug)) continue;
        const time = Date.parse(sale.soldAt);
        const key = this.saleKey(sale);
        if (time > state.time || (time === state.time && !state.idsAtTime.includes(key))) {
          sales.set(key, sale);
        }
      }

      if (!page.pagination.hasNext || page.sales.some(sale => Date.parse(sale.soldAt) < state.time)) break;
      const next = page.pagination.nextCursor;
      if (!next || visited.has(next)) throw new Error('ORD.NET returned an invalid sales cursor');
      visited.add(next);
      cursor = next;
    }

    const ordered = [...sales].sort((a, b) => Date.parse(a[1].soldAt) - Date.parse(b[1].soldAt));
    for (const [key, sale] of ordered) {
      if (this.stopped) return;
      const time = Date.parse(sale.soldAt);
      await this.twitterSvc.sendTweet(this.formatSale(sale), account, { paced: time < state.backfillBefore });
      state.idsAtTime = time === state.time ? [...state.idsAtTime, key] : [key];
      state.time = time;
      await this.saveCheckpoint(filename, state);
    }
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

  private formatSale(sale: OrdSale): NotificationMessage {
    const name = sale.inscriptionName?.replace(/\s+/g, ' ').trim() || `Inscription #${sale.inscriptionNumber}`;
    const price = formatUnits(BigInt(sale.priceSats), 8);
    const usd = Number.isFinite(sale.priceUsd) && sale.priceUsd >= 0
      ? ` ($${this.utilSvc.formatUsd(sale.priceUsd)})`
      : '';
    const date = Date.now() - Date.parse(sale.soldAt) > 3_600_000
      ? ` on ${this.dateFormatter.format(new Date(sale.soldAt))}`
      : '';
    const address = (value: string | null) => value
      ? value.length > 14 ? `${value.slice(0, 6)}...${value.slice(-4)}` : value
      : 'Unknown';

    return {
      title: `${[...name].slice(0, 56).join('')} was flipped`,
      message: `From: ${address(sale.sellerAddress)}\nTo: ${address(sale.buyerAddress)}\n\nFor: ${price} BTC${usd}${date}`,
      link: `https://ord.net/inscription/${sale.inscriptionNumber}`,
      filename: `${sale.inscriptionId}.png`,
    };
  }
}
