import { Injectable } from '@nestjs/common';
import { formatUnits, toHex } from 'viem';

const saleDateFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'America/Detroit',
});

export function formatSaleDate(timestampMs: number): string {
  return saleDateFormatter.format(timestampMs);
}

export function saleDateSuffix(timestampMs: number, now = Date.now()): string {
  const date = formatSaleDate(timestampMs);
  return date === formatSaleDate(now) ? '' : ` on ${date}`;
}

@Injectable()
export class UtilService {

  /**
   * Formats a number into a human-readable currency string with K/M/B/T suffixes
   * @param n The number to format
   * @param decimals Number of decimal places (default 2)
   * @returns Formatted currency string
   */
  public formatCash(n: number, decimals = 2): string {
    if (n === 0) return '0';
    if (n < 1) return n.toFixed(2) + '';
    if (n < 1e3) return n.toFixed(decimals) + '';
    if (n >= 1e3 && n < 1e6) return +(n / 1e3).toFixed(1) + 'K';
    if (n >= 1e6 && n < 1e9) return +(n / 1e6).toFixed(1) + 'M';
    if (n >= 1e9 && n < 1e12) return +(n / 1e9).toFixed(1) + 'B';
    if (n >= 1e12) return +(n / 1e12).toFixed(1) + 'T';
    return 0 + '';
  }

  /**
   * Extract a 32-byte hex string (0x followed by 64 hex chars) from a string if present
   * @param str - The string to search for a hex value
   * @returns The first matching 32-byte hex string found, or null if none found or input is undefined
   */
  public extractHex(str: string | undefined): `0x${string}` | null {
    if (!str) return null;
    const match = str.match(/0x[a-fA-F0-9]{64}/);
    return match ? (match[0] as `0x${string}`) : null;
  }

  /**
   * Parses a data URI into its mimetype and data components
   * @param dataURI The data URI string to parse
   * @returns Object containing mimetype, encoding (base64 or none), and data
   */
  public parseDataURI(dataURI: string): {
    mimetype: string;
    encoding: 'base64' | 'none';
    data: string;
  } | null {
    // Match the data URI pattern
    const match = dataURI.match(/^data:([^;,]+)?(?:;(base64))?,(.+)$/);

    if (!match) {
      return null;
    }

    return {
      mimetype: match[1] || '', // The mimetype (e.g., "image/png" or "image/svg+xml")
      encoding: match[2] === 'base64' ? 'base64' : 'none',
      data: match[3], // The actual content (base64 or raw)
    };
  }

  /**
   * Formats a sale price from wei, removing only tiny dust near a decimal price.
   * Some listings carry float dust (17500000000000002 wei), which would otherwise
   * print as 0.017500000000000002.
   */
  formatEthPrice(wei: bigint): string {
    const unit = BigInt(1_000_000_000);
    const rounded = ((wei + unit / BigInt(2)) / unit) * unit;
    const dust = wei - rounded;
    return formatUnits(rounded > BigInt(0) && dust >= BigInt(-32) && dust <= BigInt(32) ? rounded : wei, 18);
  }

  /**
   * Formats a P&L or cost amount: under 1 ETH up to 4 significant digits;
   * 1 ETH and up, up to 3 decimals with thousands separators. Sign is dropped.
   */
  formatEthAmount(wei: bigint): string {
    const abs = wei < BigInt(0) ? -wei : wei;
    const oneEth = BigInt(10) ** BigInt(18);
    if (abs < oneEth) {
      const digits = abs.toString().length;
      if (digits <= 4) return formatUnits(abs, 18);
      const scale = BigInt(10) ** BigInt(digits - 4);
      const rounded = ((abs + scale / BigInt(2)) / scale) * scale;
      if (rounded < oneEth) return formatUnits(rounded, 18);
    }
    const milli = (abs + BigInt(500_000_000_000_000)) / BigInt(1_000_000_000_000_000);
    const whole = (milli / BigInt(1000)).toLocaleString('en-US');
    const fraction = (milli % BigInt(1000)).toString().padStart(3, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : whole;
  }

  /**
   * Formats a percentage: a whole number at 10% and above, one decimal below,
   * with a trailing .0 dropped. Sign is dropped.
   */
  formatPercent(percent: number): string {
    const abs = Math.abs(percent);
    return abs >= 10 ? Math.round(abs).toString() : (Math.round(abs * 10) / 10).toString();
  }

  /** Formats a USD amount: 2 decimals under 1,000, otherwise K/M/B/T with 1 decimal. */
  formatUsd(n: number): string {
    if (n < 1e3) return n.toFixed(2);
    const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    const [size, suffix] = units.find(([size]) => n >= size);
    return `${(n / size).toFixed(1)}${suffix}`;
  }

  /** Normalizes a marketplace event's ethscription ID to a 0x-prefixed bytes32 string. */
  normalizeHashId(raw: unknown): `0x${string}` {
    if (typeof raw === 'bigint') return toHex(raw, { size: 32 });
    return String(raw).toLowerCase() as `0x${string}`;
  }

  /**
   * Formats an address to a shortened string
   * @param address The address to format
   * @param length The number of characters to show on each side of the ellipsis
   * @returns The formatted address
   */
  formatAddress(address: string, length = 4) {
    address = address.toLowerCase();
    return `0x${address.slice(2, length + 2)}...${address.slice(-length)}`;
  }
}
