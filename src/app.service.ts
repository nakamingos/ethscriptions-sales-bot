import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AbiEvent, formatUnits, Log, parseAbiItem, toHex } from 'viem';

import { markets } from '@/constants/markets';

import { EvmService } from '@/services/evm.service';
import { DataService } from '@/services/data.service';
import { TwitterService } from '@/services/twitter.service';
import { ImageService } from '@/services/image.service';
import { CollectionService } from '@/services/collection.service';
import { UtilService } from '@/services/util.service';

import { NotificationMessage } from '@/models/notification';
import { Market, MarketplaceEvent } from '@/models/evm';

/**
 * Main service for initializing and running the application
 */
@Injectable()
export class AppService implements OnApplicationBootstrap {
  private eventQueue: Promise<void> = Promise.resolve();
  private readonly backfillTimestampFormatter = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    timeZone: 'America/Detroit',
  });

  constructor(
    private readonly evmSvc: EvmService,
    private readonly dataSvc: DataService,
    private readonly twitterSvc: TwitterService,
    private readonly imageSvc: ImageService,
    private readonly collectionSvc: CollectionService,
    private readonly utilSvc: UtilService
  ) {}

  onApplicationBootstrap() {
    this.watchEvents();

    setTimeout(async () => {
      // Test with history or range
      try {
        if (process.env.BACKFILL_RANGE) {
          await this.runBackfill(process.env.BACKFILL_RANGE);
        } else if (process.env.RAILWAY_ENVIRONMENT_ID) {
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

  private async runBackfill(range: string): Promise<void> {
    const [startBlock, endBlock] = range.split(',').map(Number);
    if (!/^\d+,\d+$/.test(range) || !Number.isSafeInteger(startBlock) ||
        !Number.isSafeInteger(endBlock) || startBlock <= 0 || endBlock < startBlock) {
      throw new Error('BACKFILL_RANGE must contain a valid inclusive start and end block');
    }
    const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
    if (!volume || Number(process.env.TWITTER_ENABLED) !== 1) {
      throw new Error('Production backfill requires a Railway volume and TWITTER_ENABLED=1');
    }

    const filename = join(volume, `sales-backfill-${range}.json`);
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
    Logger.log(`Resuming sale backfill at block ${cursor.block} through ${endBlock}`, 'AppService');
    await this.evmSvc.indexPreviousEventsMultiMarket(
      markets,
      { startBlock: cursor.block, endBlock },
      async (logs, toBlock) => {
        for (const { log, market, event } of this.sortLogsInChainOrder(logs)) {
          const block = Number(log.blockNumber);
          if (block === cursor.block && log.logIndex <= cursor.logIndex) continue;
          await this.handleEvent(market, event, [log], { pacedPost: true });
          await checkpoint(block, log.logIndex);
        }
        await checkpoint(Number(toBlock) + 1, -1);
      },
      { chunkSize: 5000, stopOnError: true },
    );
    Logger.log(`Sale backfill completed through block ${endBlock}`, 'AppService');
  }

  /**
   * Sets up event watchers for all configured marketplace events
   * 
   * Iterates through each marketplace and its associated events, creating event listeners
   * that will trigger when sales occur.
   */
  async watchEvents() {
    // Iterate markets
    for (const market of markets) {
      // Iterate events for each market
      for (const marketEvent of market.events) {
        // Example usage
        const eventEmitter = this.evmSvc.watchEvent(market, marketEvent);
        Logger.log(`Watching event <${marketEvent.name}> on ${market.marketplaceName}`, 'AppService');
        eventEmitter.on('event', async (logs: Log[]) => {
          for (const log of logs) {
            try {
              await this.handleEvent(market, marketEvent, [log]);
            } catch (error) {
              Logger.error(error, undefined, 'AppService');
            }
          }
        });
      }
    }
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

  private formatBackfillTimestamp(unixTimestampSeconds: number): string {
    const parts = this.backfillTimestampFormatter.formatToParts(
      new Date(unixTimestampSeconds * 1000),
    );

    const values = Object.fromEntries(
      parts
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, part.value]),
    );

    return `on ${values.month} ${values.day}, ${values.year} • ${values.hour}:${values.minute} ${values.dayPeriod}`;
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
    options?: { pacedPost?: boolean }
  ) {
    // Logger.log(`New event: ${market.marketplaceName} -- ${marketEvent.name}`, 'AppService');

    if (!logs.length) return;

    const eventType = parseAbiItem(marketEvent.signature) as AbiEvent;
    const log = logs[0] as (Log<bigint, number, boolean, typeof eventType> | undefined);
    if (!log) return;

    const txHash = log.transactionHash;
    
    // Extract hashId and handle different formats
    let hashId = log.args[marketEvent.hashIdTarget];
    if (typeof hashId === 'bigint') {
      hashId = toHex(hashId);
      // Ensure hashId is bytes32 (32 bytes = 64 hex chars + '0x' prefix = 66 chars)
      if (hashId.length < 66) {
        hashId = hashId.replace('0x', '0x' + '0'.repeat(66 - hashId.length));
      }
    }
    const value = formatUnits(log.args[marketEvent.valueTarget], 18);
    const seller = log.args[marketEvent.sellerTarget];
    const buyer = log.args[marketEvent.buyerTarget];
    // Check if it's supported
    const collectionMetadata = await this.collectionSvc.getSupportedInscription(hashId);
    if (!collectionMetadata) {
      Logger.debug(`Inscription ${hashId} is not from a supported collection`, 'AppService');
      return;
    }

    const useLinkPreview = process.env.TWITTER_MINGOMART_LINK_PREVIEW === '1';
    const saveImages = Boolean(Number(process.env.SAVE_IMAGES));
    Logger.log(`New event from supported collection: ${collectionMetadata.collectionName}`, 'AppService');

    let imageAttachment: Buffer | undefined;
    if (!useLinkPreview || saveImages) {
      if (collectionMetadata.collectionImageHash) {
        const collectionImage = await this.evmSvc.getInscriptionImageFromHashId(collectionMetadata.collectionImageHash);
        if (collectionImage) collectionMetadata.collectionImageUri = collectionImage;
      }

      const inscriptionImageUri = await this.evmSvc.getInscriptionImageFromHashId(hashId);
      if (!inscriptionImageUri) return;
      imageAttachment = await this.imageSvc.generate(hashId, value, txHash, inscriptionImageUri, collectionMetadata);
    }

    const [buyerEns, sellerEns] = await Promise.all([
      this.evmSvc.getEnsName(buyer),
      this.evmSvc.getEnsName(seller),
    ]);

    // Create the notification message
    const priceLine = options?.pacedPost
      ? `For: ${value} ETH ${this.formatBackfillTimestamp(await this.evmSvc.getBlockTimestamp(log.blockNumber))} ET`
      : `For: ${value} ETH ($${this.utilSvc.formatCash(Number(value) * this.dataSvc.usdPrice)})`;
    const notificationMessage: NotificationMessage = {
      title: `${collectionMetadata.itemName} was SOLD!`,
      message: `${priceLine}\n\nSeller: ${sellerEns || this.utilSvc.formatAddress(seller)}\nBuyer: ${buyerEns || this.utilSvc.formatAddress(buyer)}`,
      link: useLinkPreview
        ? `https://mingomart.nakamingos.io/details/${hashId}`
        : this.getSaleLink(market, collectionMetadata.itemIndex, hashId, txHash),
      imageBuffer: useLinkPreview ? undefined : imageAttachment,
      filename: `${hashId}.png`,
    };

    // Post to twitter
    const twitterAccount = collectionMetadata.twitterAccount; // Retrieve the Twitter account
    if (!twitterAccount) {
      Logger.error(`No Twitter account configured for collection: ${collectionMetadata.collectionName}`, 'AppService');
      return;
    }
    await this.twitterSvc.sendTweet(notificationMessage, twitterAccount, {
      paced: options?.pacedPost,
    });

    // Save the image
    if (saveImages && imageAttachment) {
      await this.imageSvc.saveImage(collectionMetadata.collectionName, hashId, imageAttachment);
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
