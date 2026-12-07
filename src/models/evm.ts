export type MarketplaceEvent = {
  signature: string;
  name: string;
  /** Follows the item name in the post title. Defaults to "was flipped". */
  saleTitle?: string;
} & EventTargets;

export interface Market {
  marketplaceName: string;
  marketplaceUrl?: string;
  saleLinkTemplate?: string;
  address: `0x${string}`;
  events: MarketplaceEvent[];
}

export interface EventTargets {
  hashIdTarget: string;
  valueTarget: string;
  sellerTarget: string;
  buyerTarget: string;
}

export interface Events {
  protocol: {
    transfer: string;
  };
}
