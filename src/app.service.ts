import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AbiEvent, formatUnits, Log, parseAbiItem } from 'viem';

import { markets } from '@/constants/markets';

import { EvmService } from '@/services/evm.service';
import { DataService, MINGO_MART_ITEM_LINK } from '@/services/data.service';
import { TwitterService } from '@/services/twitter.service';
import { ImageService } from '@/services/image.service';
import { CollectionService } from '@/services/collection.service';
import { UtilService } from '@/services/util.service';
import { SaleHistoryService, SellerCost } from '@/services/sale-history.service';
import { OrdSalesService } from '@/services/ord-sales.service';

import { NotificationMessage } from '@/models/notification';
import { Market, MarketplaceEvent } from '@/models/evm';

/**
 * Main service for initializing and running the application
 */
@Injectable()
export class AppService implements OnApplicationBootstrap {
  private eventQueue: Promise<void> = Promise.resolve();
  private readonly saleDateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'America/Detroit',
  });

  constructor(
    private readonly evmSvc: EvmService,
    private readonly dataSvc: DataService,
    private readonly twitterSvc: TwitterService,
    private readonly imageSvc: ImageService,
    private readonly collectionSvc: CollectionService,
    private readonly utilSvc: UtilService,
    private readonly saleHistorySvc: SaleHistoryService,
    private readonly ordSalesSvc: OrdSalesService,
  ) {}

  onApplicationBootstrap() {
    this.watchEvents();

    setTimeout(async () => {
      const ittybitsRange = process.env.ITTYBITS_BACKFILL_RANGE;
      const generalRange = process.env.BACKFILL_RANGE;
      if (ittybitsRange || generalRange) {
        const run = (range: string, account?: { only?: string; exclude?: string }) =>
          this.runBackfill(range, account).catch(error => {
            Logger.error(`Historical sale scan failed: ${error.message}`, 'AppService');
          });
        await Promise.all([
          ittybitsRange ? run(ittybitsRange, { only: 'ittybits_bot' }) : undefined,
          generalRange ? run(generalRange, { exclude: ittybitsRange ? 'ittybits_bot' : undefined }) : undefined,
        ]);
        return;
      }

      // Test with history or range
      try {
        if (process.env.RAILWAY_ENVIRONMENT_ID) {
          // A Railway deploy should only post historical sales when explicitly configured.
          return;
        } else if (Number(process.env.TEST_WITH_HISTORY)) {
          await this.testWithHistory();
        } else if (process.env.TEST_WITH_RANGE?.split(',').length === 2) {
          await this.testWithRange();
        }
      } catch (error) {
        Logger.error(`Historical sale scan failed: ${error.message}`, 'AppService');
      }
    }, 5000);
  }

  private async runBackfill(range: string, account?: { only?: string; exclude?: string }): Promise<void> {
    const [startBlock, endBlock] = range.split(',').map(Number);
    if (!/^\d+,\d+$/.test(range) || !Number.isSafeInteger(startBlock) ||
        !Number.isSafeInteger(endBlock) || startBlock <= 0 || endBlock < startBlock) {
      throw new Error('BACKFILL_RANGE must contain a valid inclusive start and end block');
    }
    const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
    if (!volume || Number(process.env.TWITTER_ENABLED) !== 1) {
      throw new Error('Production backfill requires a Railway volume and TWITTER_ENABLED=1');
    }

    const streamName = account?.only ? `${account.only}-` : '';
    const filename = join(volume, `sales-backfill-${streamName}${range}.json`);
    let cursor = { block: startBlock, logIndex: -1 };
    try {
      const saved = JSON.parse(await readFile(filename, 'utf8'));
      if (!Number.isSafeInteger(saved.block) || saved.block < startBlock || saved.block > endBlock + 1 ||
          !Number.isSafeInteger(saved.logIndex) || saved.logIndex < -1) {
        throw new Error('Invalid backfill checkpoint');
      }
      cursor = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const checkpoint = async (block: number, logIndex: number) => {
      cursor = { block, logIndex };
      await writeFile(`${filename}.tmp`, JSON.stringify(cursor));
      await rename(`${filename}.tmp`, filename);
    };
    await checkpoint(cursor.block, cursor.logIndex);
    Logger.log(`Resuming ${account?.only ? `${account.only} ` : ''}sale backfill at block ${cursor.block} through ${endBlock}`, 'AppService');
    let ordinals: Awaited<ReturnType<OrdSalesService['prepareEthBackfill']>> | undefined;
    let endTime: number | undefined;
    if (!account?.only && process.env.ORD_SYNC_ETH_BACKFILL === '1' && process.env.ORD_DRY_RUN === '0') {
      const [startTimestamp, endTimestamp] = await Promise.all([
        this.evmSvc.getBlockTimestamp(BigInt(Math.min(cursor.block, endBlock))),
        this.evmSvc.getBlockTimestamp(BigInt(endBlock)),
      ]);
      endTime = endTimestamp * 1000;
      Logger.log(`Synchronizing ORD.NET backfill to Ethereum block ${cursor.block} (${new Date(startTimestamp * 1000).toISOString()})`, 'AppService');
      ordinals = await this.ordSalesSvc.prepareEthBackfill(startTimestamp * 1000, endTime);
    }

    const replay = process.env.BACKFILL_REPLAY_POSTS;
    if (!account?.only && replay) await this.replayBackfillPosts(replay, volume);

    await this.evmSvc.indexPreviousEventsMultiMarket(
      markets,
      { startBlock: cursor.block, endBlock },
      async (logs, toBlock) => {
        const nextOrdinalTime = ordinals?.nextTime();
        const chunkEnd = nextOrdinalTime == null ? undefined : await this.evmSvc.getBlockTimestamp(toBlock);
        const mergeInChunk = chunkEnd != null && nextOrdinalTime <= chunkEnd * 1000;
        let timestampBlock: bigint | undefined;
        let blockTimestamp: number | undefined;
        for (const { log, market, event } of this.sortLogsInChainOrder(logs)) {
          const block = Number(log.blockNumber);
          if (block === cursor.block && log.logIndex <= cursor.logIndex) continue;
          if (mergeInChunk && ordinals.nextTime() != null) {
            if (timestampBlock !== log.blockNumber) {
              timestampBlock = log.blockNumber;
              blockTimestamp = log.blockNumber === toBlock
                ? chunkEnd
                : await this.evmSvc.getBlockTimestamp(log.blockNumber);
            }
            await ordinals.publishThrough(blockTimestamp * 1000);
          }
          await this.handleEvent(market, event, [log], {
            pacedPost: true,
            account,
            blockTimestamp: timestampBlock === log.blockNumber ? blockTimestamp : undefined,
          });
          await checkpoint(block, log.logIndex);
        }
        if (mergeInChunk) await ordinals.publishThrough(chunkEnd * 1000);
        await checkpoint(Number(toBlock) + 1, -1);
      },
      { chunkSize: this.evmSvc.saleScanChunkSize, stopOnError: true },
    );
    if (ordinals) await ordinals.publishThrough(endTime);
    Logger.log(`Sale backfill completed through block ${endBlock}`, 'AppService');
  }

  private async replayBackfillPosts(raw: string, volume: string): Promise<void> {
    const posts = JSON.parse(raw) as Array<Pick<NotificationMessage, 'title' | 'message' | 'link'>>;
    if (!Array.isArray(posts) || !posts.length || posts.some(post =>
      typeof post?.title !== 'string' || !post.title.trim() || typeof post.message !== 'string' ||
      typeof post.link !== 'string' || !MINGO_MART_ITEM_LINK.test(post.link) || !post.link.includes('?r='))) {
      throw new Error('BACKFILL_REPLAY_POSTS must contain sale text and versioned Mingo Mart item links');
    }

    const id = createHash('sha256').update(JSON.stringify(posts)).digest('hex');
    const filename = join(volume, `sales-backfill-replay-${id}.json`);
    let next = 0;
    try {
      next = JSON.parse(await readFile(filename, 'utf8'));
      if (!Number.isSafeInteger(next) || next < 0 || next > posts.length) throw new Error('Invalid replay checkpoint');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    Logger.log(`NoMoreLabsSales has ${posts.length - next} replacement backfill posts remaining`, 'AppService');
    while (next < posts.length) {
      const { title, message, link } = posts[next];
      await this.twitterSvc.sendTweet({ title, message, link, filename: 'preview.png' }, 'NoMoreLabsSales', {
        paced: true,
        requireMingoMartPreview: true,
      });
      next++;
      await writeFile(`${filename}.tmp`, JSON.stringify(next));
      await rename(`${filename}.tmp`, filename);
      Logger.log(`NoMoreLabsSales replacement backfill post ${next}/${posts.length} submitted: ${title}`, 'AppService');
    }
  }

  private watchEvents() {
    const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
    const checkpoint = volume ? join(volume, 'sales-live-block') : undefined;
    let lastBlock: bigint | undefined;
    const saveBlock = async (block: bigint) => {
      if (checkpoint) {
        await writeFile(`${checkpoint}.tmp`, block.toString());
        await rename(`${checkpoint}.tmp`, checkpoint);
      }
      lastBlock = block;
    };

    const poll = async () => {
      try {
        const head = await this.evmSvc.getLatestBlock();
        if (lastBlock == null) {
          let start = head;
          if (checkpoint) {
            try {
              const saved = (await readFile(checkpoint, 'utf8')).trim();
              if (!/^\d+$/.test(saved)) throw new Error('Invalid live checkpoint');
              start = BigInt(saved);
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
          }
          await saveBlock(start);
          Logger.log(`Live scan tracking ${markets.length} marketplaces from block ${start} on a 60-second interval`, 'AppService');
        }
        if (head <= lastBlock) return;

        await this.evmSvc.indexPreviousEventsMultiMarket(
          markets,
          { startBlock: Number(lastBlock + BigInt(1)), endBlock: Number(head) },
          async (logs, toBlock) => {
            for (const { log, market, event } of this.sortLogsInChainOrder(logs)) {
              try {
                await this.handleEvent(market, event, [log]);
              } catch (error) {
                Logger.error(`Live sale ${log.transactionHash} failed (${error.name})`, 'AppService');
              }
            }
            await saveBlock(toBlock);
          },
          { chunkSize: this.evmSvc.saleScanChunkSize, stopOnError: true, live: true },
        );
      } catch (error) {
        Logger.error(`Combined live polling failed (${error.name})`, 'AppService');
      } finally {
        setTimeout(poll, 60_000);
      }
    };
    void poll();
  }

  private enqueueEventHandling(
    market: Market,
    marketEvent: MarketplaceEvent,
    logs: Log[],
    options?: { pacedPost?: boolean },
  ): Promise<void> {
    const queuedTask = this.eventQueue.then(() => this.handleEvent(market, marketEvent, logs, options));
    this.eventQueue = queuedTask.catch((error) => {
      Logger.error(error, undefined, 'AppService');
    });
    return queuedTask;
  }

  private sortLogsInChainOrder(
    logs: Array<{ log: Log; market: Market; event: MarketplaceEvent }>,
  ) {
    return [...logs].sort((a, b) => {
      const blockDiff = this.compareBigInt(a.log.blockNumber, b.log.blockNumber);
      if (blockDiff !== 0) return blockDiff;

      const txDiff = this.compareNumber(a.log.transactionIndex, b.log.transactionIndex);
      if (txDiff !== 0) return txDiff;

      return this.compareNumber(a.log.logIndex, b.log.logIndex);
    });
  }

  private compareBigInt(a?: bigint, b?: bigint): number {
    const left = a ?? BigInt(0);
    const right = b ?? BigInt(0);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  }

  private compareNumber(a?: number, b?: number): number {
    const left = a ?? 0;
    const right = b ?? 0;
    return left - right;
  }

  /**
   * Builds the post body in the same order and wording as Mingo Mart's Discord sale posts:
   * From/To, For with USD at sale time, then P&L and Paid when the seller's cost is known.
   * Older sales get a date line, since X only shows when the post went out.
   */
  private buildSaleMessage(sale: {
    title: string;
    seller: string;
    buyer: string;
    priceWei: bigint;
    usdPrice: number;
    cost: SellerCost | null;
    timestamp: number;
  }): string {
    const lines = [`From: ${sale.seller}`, `To: ${sale.buyer}`, ''];

    const priceEth = this.utilSvc.formatEthPrice(sale.priceWei);
    const usd = sale.usdPrice > 0
      ? ` ($${this.utilSvc.formatUsd(Number(formatUnits(sale.priceWei, 18)) * sale.usdPrice)})`
      : '';
    const date = Date.now() / 1000 - sale.timestamp > 3600
      ? ` on ${this.saleDateFormatter.format(new Date(sale.timestamp * 1000))}`
      : '';
    lines.push(`For: ${priceEth} ETH${usd}${date}`);

    const costLines: string[] = [];
    if (sale.cost) {
      const profit = sale.priceWei - sale.cost.wei;
      const zero = BigInt(0);
      const sign = profit > zero ? '+' : profit < zero ? '-' : '';
      const percent = sale.cost.wei > zero
        ? ` (${sign}${this.utilSvc.formatPercent(Number((profit * BigInt(1_000_000)) / sale.cost.wei) / 10_000)}%)`
        : '';
      const label = sale.cost.label;
      const paid = label === 'free mint' || label === 'free airdrop'
        ? label
        : `${this.utilSvc.formatEthAmount(sale.cost.wei)} ETH${label ? ` ${label}` : ''}`;
      costLines.push(`P&L: ${sign}${this.utilSvc.formatEthAmount(profit)} ETH${percent}`, `Paid: ${paid}`);
    }

    const fullMessage = [...lines, ...costLines].join('\n');
    // X counts the URL as 23 characters. Count non-ASCII characters conservatively.
    const weightedLength = [...`${sale.title}\n\n${fullMessage}\n\n`]
      .reduce((length, character) => length + (character.charCodeAt(0) > 127 ? 2 : 1), 23);
    return weightedLength <= 280 ? fullMessage : lines.join('\n');
  }

  private getSaleLink(
    market: Market,
    itemIndex: number | undefined,
    hashId: string,
    txHash: `0x${string}`,
  ): string {
    if (market.marketplaceUrl === 'https://ittybits.xyz' && itemIndex != null) {
      return `${market.marketplaceUrl}/${itemIndex}`;
    }

    if (market.saleLinkTemplate) {
      return market.saleLinkTemplate.replace('<ethscription_ID>', hashId);
    }

    if (market.marketplaceUrl) {
      return market.marketplaceUrl;
    }

    return `https://etherscan.io/tx/${txHash}`;
  }

  /**
   * Handles marketplace events by processing sale logs and fetching inscription data
   * 
   * @param market - The marketplace where the sale occurred (e.g. Ethscriptions.com, Etch Market)
   * @param marketEvent - Details about the specific event type being handled
   * @param logs - Array of event logs containing sale data
   */
  async handleEvent(
    market: Market, 
    marketEvent: MarketplaceEvent, 
    logs: Log[],
    options?: { pacedPost?: boolean; account?: { only?: string; exclude?: string }; blockTimestamp?: number }
  ) {
    // Logger.log(`New event: ${market.marketplaceName} -- ${marketEvent.name}`, 'AppService');

    if (!logs.length) return;

    const eventType = parseAbiItem(marketEvent.signature) as AbiEvent;
    const log = logs[0] as (Log<bigint, number, boolean, typeof eventType> | undefined);
    if (!log) return;

    const txHash = log.transactionHash;
    
    const hashId = this.utilSvc.normalizeHashId(log.args[marketEvent.hashIdTarget]);
    const priceWei = log.args[marketEvent.valueTarget] as bigint;
    const value = formatUnits(priceWei, 18);
    const seller = log.args[marketEvent.sellerTarget];
    const buyer = log.args[marketEvent.buyerTarget];
    if (!priceWei || /^0x0{40}$/i.test(String(buyer))) return; // e.g. an auction settled with no bids
    // Check if it's supported
    const collectionMetadata = await this.collectionSvc.getSupportedInscription(hashId);
    if (!collectionMetadata) {
      Logger.debug(`Inscription ${hashId} is not from a supported collection`, 'AppService');
      return;
    }
    const twitterAccount = collectionMetadata.twitterAccount;
    if ((options?.account?.only && twitterAccount !== options.account.only) ||
        (options?.account?.exclude && twitterAccount === options.account.exclude)) return;

    const useLinkPreview = process.env.TWITTER_MINGOMART_LINK_PREVIEW === '1';
    const ittybitNumber = collectionMetadata.twitterAccount === 'ittybits_bot'
      ? collectionMetadata.itemName?.match(/#(\d+)\s*$/)?.[1]
      : undefined;
    const ittybitLink = ittybitNumber != null ? `https://ittybits.xyz/${Number(ittybitNumber)}` : undefined;
    const attachMingoMartCard = useLinkPreview && !ittybitLink && process.env.BUFFER_ATTACH_MINGOMART_PREVIEW === '1';
    const saveImages = Boolean(Number(process.env.SAVE_IMAGES));
    Logger.log(`New event from supported collection: ${collectionMetadata.collectionName}`, 'AppService');

    // Mingo Mart mode posts Mingo Mart's card; otherwise the bot draws its own
    let generatedImage: Buffer | undefined;
    if (!useLinkPreview || saveImages) {
      if (collectionMetadata.collectionImageHash) {
        const collectionImage = await this.evmSvc.getInscriptionImageFromHashId(collectionMetadata.collectionImageHash);
        if (collectionImage) collectionMetadata.collectionImageUri = collectionImage;
      }

      const inscriptionImageUri = await this.evmSvc.getInscriptionImageFromHashId(hashId);
      if (inscriptionImageUri) {
        generatedImage = await this.imageSvc.generate(hashId, value, txHash, inscriptionImageUri, collectionMetadata);
      } else if (!useLinkPreview) {
        return;
      }
    }

    const [buyerEns, sellerEns, timestamp, cost, mingoMartCard] = await Promise.all([
      this.evmSvc.getEnsName(buyer),
      this.evmSvc.getEnsName(seller),
      options?.blockTimestamp ?? this.evmSvc.getBlockTimestamp(log.blockNumber),
      this.saleHistorySvc.getSellerCost({
        hashId,
        seller,
        blockNumber: log.blockNumber,
        transactionIndex: log.transactionIndex,
      }),
      attachMingoMartCard ? this.dataSvc.fetchMingoMartCard(hashId) : Promise.resolve(null),
    ]);

    // Create the notification message
    const singularNames: Record<string, string> = {
      'nakamingos': 'Nakamingo',
      'misprint mingos': 'Misprint Mingo',
      'call data comrades': 'Comrade',
      'comrades of the dead': 'Comrade',
      'nml death certificates': 'Death Certificate',
      '24px': '24px',
      'letterpunks': 'Letterpunk',
    };
    const singleName = singularNames[collectionMetadata.collectionName.toLowerCase()];
    const tokenId = collectionMetadata.itemIndex ?? collectionMetadata.itemName?.match(/#(\d+)\s*$/)?.[1];
    const itemTitle = singleName && tokenId != null
      ? `${singleName} #${tokenId}`
      : collectionMetadata.itemName || collectionMetadata.collectionName;
    const title = `${[...itemTitle].slice(0, 56).join('')} ${marketEvent.saleTitle ?? 'was flipped'}`;
    const notificationMessage: NotificationMessage = {
      title,
      message: this.buildSaleMessage({
        title,
        seller: sellerEns && [...sellerEns].length <= 32 ? sellerEns : this.utilSvc.formatAddress(seller),
        buyer: buyerEns && [...buyerEns].length <= 32 ? buyerEns : this.utilSvc.formatAddress(buyer),
        priceWei,
        usdPrice: await this.dataSvc.getUsdPriceAt(timestamp),
        cost,
        timestamp,
      }),
      link: useLinkPreview
        ? ittybitLink ?? `https://mingomart.nakamingos.io/details/${hashId}`
        : this.getSaleLink(market, collectionMetadata.itemIndex, hashId, txHash),
      // Without a card, X draws a link preview from the Mingo Mart URL instead
      imageBuffer: useLinkPreview ? mingoMartCard ?? undefined : generatedImage,
      filename: `${hashId}.png`,
    };

    // Post to twitter
    if (!twitterAccount) {
      Logger.error(`No Twitter account configured for collection: ${collectionMetadata.collectionName}`, 'AppService');
      return;
    }
    await this.twitterSvc.sendTweet(notificationMessage, twitterAccount, {
      paced: options?.pacedPost,
    });

    // Save the image
    if (saveImages && generatedImage) {
      await this.imageSvc.saveImage(collectionMetadata.collectionName, hashId, generatedImage);
    }
  }

  /**
   * Test method that processes historical events from all configured markets
   * Used for testing event handling with past events rather than live events
   * 
   * Iterates through all markets and their events, processing all historical events found
   * This allows testing the full event handling pipeline with real past data
   */
  async testWithHistory() {
    Logger.log(`Testing with history: ${process.env.TEST_WITH_HISTORY}`, 'AppService');
    
    // Query all marketplaces at once and process each chunk immediately
    await this.evmSvc.indexPreviousEventsMultiMarket(
      markets,
      Number(process.env.TEST_WITH_HISTORY),
      async (logs) => {
        for (const { log, market, event } of this.sortLogsInChainOrder(logs)) {
          await this.enqueueEventHandling(market, event, [log], {
            pacedPost: true,
          });
        }
      }
    );
  }

  /**
   * Test method that processes historical events from all configured markets
   * Used for testing event handling with past events rather than live events
   * 
   * Iterates through all markets and their events, processing all historical events found
   * This allows testing the full event handling pipeline with real past data
   */
  async testWithRange() {
    Logger.log(`Testing with range: ${process.env.TEST_WITH_RANGE}`, 'AppService');
    
    // Query all marketplaces at once and process each chunk immediately
    await this.evmSvc.indexPreviousEventsMultiMarket(
      markets,
      {
        startBlock: Number(process.env.TEST_WITH_RANGE.split(',')[0]),
        endBlock: Number(process.env.TEST_WITH_RANGE.split(',')[1])
      },
      async (logs) => {
        for (const { log, market, event } of this.sortLogsInChainOrder(logs)) {
          await this.enqueueEventHandling(market, event, [log], {
            pacedPost: true,
          });
        }
      }
    );
  }
}
