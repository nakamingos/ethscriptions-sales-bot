import { Injectable, Logger } from '@nestjs/common';

import { AbiEvent, decodeEventLog, parseAbiItem, toEventSelector } from 'viem';

import { markets } from '@/constants/markets';

import { DataService } from '@/services/data.service';
import { EvmService } from '@/services/evm.service';
import { UtilService } from '@/services/util.service';

export interface SellerCost {
  wei: bigint;
  /** Shown after the amount on the Paid row, e.g. "to inscribe" */
  label?: 'to inscribe' | 'to mint' | 'free mint' | 'free airdrop';
}

export interface SaleContext {
  hashId: `0x${string}`;
  seller: `0x${string}`;
  blockNumber: bigint;
  transactionIndex: number;
}

/** Stop after this many receipts so an item with a long history can't stall a post */
const MAX_RECEIPTS = 8;

/**
 * Works out what a seller last paid for an item, so a sale post can show P&L
 */
@Injectable()
export class SaleHistoryService {
  private readonly marketAddresses = new Set(markets.map(market => market.address.toLowerCase()));

  constructor(
    private readonly dataSvc: DataService,
    private readonly evmSvc: EvmService,
    private readonly utilSvc: UtilService,
  ) {}

  /**
   * Returns the seller's cost, or null when it isn't known.
   *
   * Walks the item's transfers backwards from the sale to the last one that reached the seller:
   * - the item's creation, when the seller inscribed it themselves: gas plus value, "to inscribe";
   * - a transfer whose transaction holds a known market sale to the seller: that price;
   * - a transfer back out of a market's escrow (a cancelled listing): skipped;
   * - anything else (a gift, a move between wallets, an airdrop): unknown.
   */
  async getSellerCost(sale: SaleContext): Promise<SellerCost | null> {
    try {
      const inscription = await this.dataSvc.fetchInscriptionByHashId(sale.hashId);
      const seller = sale.seller.toLowerCase();
      const transfers = (inscription?.ethscription_transfers ?? [])
        .filter(transfer => {
          const block = BigInt(transfer.block_number);
          return block < sale.blockNumber ||
            (block === sale.blockNumber && Number(transfer.transaction_index) < sale.transactionIndex);
        })
        .sort((a, b) =>
          Number(BigInt(a.block_number) - BigInt(b.block_number)) ||
          Number(a.transaction_index) - Number(b.transaction_index))
        .reverse();

      let receipts = 0;
      for (const transfer of transfers) {
        if (transfer.to_address.toLowerCase() !== seller) continue;

        if (transfer.transaction_hash.toLowerCase() === sale.hashId.toLowerCase()) {
          if (inscription.creator.toLowerCase() !== seller) {
            if (inscription.mintKind === 'free') return { wei: BigInt(0), label: 'free mint' };
            if (inscription.mintKind === 'airdrop') return { wei: BigInt(0), label: 'free airdrop' };
            return inscription.mintKind === 'paid' && inscription.mintCost != null
              ? { wei: BigInt(inscription.mintCost), label: 'to mint' }
              : null;
          }
          return {
            wei: BigInt(inscription.transaction_fee) + BigInt(inscription.value),
            label: 'to inscribe',
          };
        }

        if (++receipts > MAX_RECEIPTS) return null;
        const price = await this.findPurchasePrice(transfer.transaction_hash as `0x${string}`, sale.hashId, seller);
        if (price != null) return { wei: price };
        if (this.marketAddresses.has(transfer.from_address.toLowerCase())) continue;
        return null;
      }
      return null;
    } catch (error) {
      Logger.warn(`Could not work out the seller's cost for ${sale.hashId}: ${error.message}`, 'SaleHistoryService');
      return null;
    }
  }

  /** Finds a known market's sale of the item to the buyer in a transaction, and returns its price */
  private async findPurchasePrice(
    txHash: `0x${string}`,
    hashId: `0x${string}`,
    buyer: string,
  ): Promise<bigint | null> {
    const receipt = await this.evmSvc.getTransactionReceipt(txHash);
    for (const log of receipt.logs) {
      const market = markets.find(m => m.address.toLowerCase() === log.address.toLowerCase());
      if (!market) continue;

      const { topics } = log as typeof log & { topics: [`0x${string}`, ...`0x${string}`[]] };
      for (const marketEvent of market.events) {
        // viem doesn't check topic0 when the ABI holds a single event, so other events would decode too
        if (topics[0] !== toEventSelector(marketEvent.signature)) continue;

        let args: Record<string, unknown>;
        try {
          const decoded = decodeEventLog({
            abi: [parseAbiItem(marketEvent.signature) as AbiEvent],
            data: log.data,
            topics,
          }) as { args?: unknown };
          args = decoded.args as Record<string, unknown>;
        } catch {
          continue;
        }

        if (this.utilSvc.normalizeHashId(args[marketEvent.hashIdTarget]) === hashId.toLowerCase() &&
            String(args[marketEvent.buyerTarget]).toLowerCase() === buyer) {
          return args[marketEvent.valueTarget] as bigint;
        }
      }
    }
    return null;
  }
}
