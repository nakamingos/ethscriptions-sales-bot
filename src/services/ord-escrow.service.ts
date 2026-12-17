import { Injectable, Logger } from '@nestjs/common';

const BITCOIN_API = 'https://mempool.space/api';

interface BitcoinTx {
  status: { confirmed: boolean; block_height?: number };
  vin: Array<{ prevout: { value: number } | null }>;
  vout: Array<{ value: number; scriptpubkey_address?: string }>;
}

/**
 * Finds who received an inscription when ORD.NET reports an escrow address as the buyer.
 *
 * ORD.NET settles most sales in two transactions: seller to a one-time P2WSH escrow, then escrow
 * to the buyer in the same block. Its API reports the first one, so buyerAddress is the escrow.
 */
@Injectable()
export class OrdEscrowService {
  private readonly logger = new Logger(OrdEscrowService.name);

  /** Returns the real recipient, the reported buyer when there's no escrow, or null when the lookup fails. */
  async resolveBuyer(txid: string | null, buyer: string | null): Promise<string | null> {
    if (!buyer || !/^bc1q[a-z0-9]{58}$/i.test(buyer)) return buyer;
    if (!txid) return null;

    try {
      const sale = await this.read<BitcoinTx>(`/tx/${txid}`);
      const outputs = sale.vout.flatMap((output, index) => output.scriptpubkey_address === buyer ? [index] : []);
      if (outputs.length !== 1) return null;

      const spend = await this.read<{ spent: boolean; txid?: string; vin?: number }>(
        `/tx/${txid}/outspend/${outputs[0]}`);
      if (!spend.spent) return buyer;
      const payout = await this.read<BitcoinTx>(`/tx/${spend.txid}`);
      // A later spend is the buyer moving or selling the item, not the escrow paying out
      if (!payout.status.confirmed || payout.status.block_height !== sale.status.block_height) return buyer;

      // Ordinal theory: sats leave in the order they entered
      let position = payout.vin.slice(0, spend.vin).reduce((total, input) => total + input.prevout.value, 0);
      for (const output of payout.vout) {
        if (position < output.value) return output.scriptpubkey_address ?? null;
        position -= output.value;
      }
      return null;
    } catch (error) {
      this.logger.warn(`Could not resolve the buyer of ${txid}: ${error.message}`);
      return null;
    }
  }

  private async read<T>(path: string): Promise<T> {
    const response = await fetch(BITCOIN_API + path, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Bitcoin API returned HTTP ${response.status}`);
    return await response.json() as T;
  }
}
