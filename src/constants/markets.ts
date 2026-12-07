import { Market } from '@/models/evm';

import * as signatures from '@/constants/signatures';

export const markets: Market[] = [
  {
    marketplaceName: 'Ethscriptions.com',
    marketplaceUrl: 'https://ethscriptions.com',
    address: '0xD729A94d6366a4fEac4A6869C8b3573cEe4701A9' as `0x${string}`,
    events: [
      {
        signature: signatures.ethscriptionsDotComSaleSignature,
        name: 'EthscriptionPurchased',
        hashIdTarget: 'ethscriptionId',
        valueTarget: 'price',
        sellerTarget: 'seller',
        buyerTarget: 'buyer',
      }
    ]
  },
  {
    marketplaceName: 'Etch Market',
    marketplaceUrl: 'https://etch.market',
    address: '0x57b8792c775D34Aa96092400983c3e112fCbC296' as `0x${string}`,
    events: [
      {
        signature: signatures.etchSaleSignature,
        name: 'EthscriptionOrderExecuted',
        hashIdTarget: 'ethscriptionId',
        valueTarget: 'price',
        sellerTarget: 'seller',
        buyerTarget: 'buyer',
      }
    ]
  },
  {
    marketplaceName: 'EtherPhunks Market',
    marketplaceUrl: 'https://etherphunks.eth.limo',
    saleLinkTemplate: 'https://ethereumphunks.com/details/<ethscription_ID>',
    address: '0xD3418772623Be1a3cc6B6D45CB46420CEdD9154a' as `0x${string}`,
    events: [
      {
        signature: signatures.etherPhunksSaleSignature,
        name: 'PhunkBought',
        hashIdTarget: 'phunkId',
        valueTarget: 'value',
        sellerTarget: 'fromAddress',
        buyerTarget: 'toAddress',
      }
    ]
  },
  {
    marketplaceName: 'MemeScribe',
    marketplaceUrl: 'https://memescribe.app',
    address: '0x0e720B468737664Ec57bb545F798F71bC57605c1' as `0x${string}`,
    events: [
      {
        signature: signatures.memeScribeSaleSignature,
        name: 'EthscriptionPurchased',
        hashIdTarget: 'ethscriptionId',
        valueTarget: 'price',
        sellerTarget: 'seller',
        buyerTarget: 'buyer',
      }
    ]
  },
  {
    // Items sit in this contract during an auction, so transfers back out are treated like escrow withdrawals
    marketplaceName: 'Mingo Mart Auctions',
    marketplaceUrl: 'https://mingomart.nakamingos.io',
    saleLinkTemplate: 'https://mingomart.nakamingos.io/details/<ethscription_ID>',
    address: '0xdd5e5766c65b6446e5c58c617e53a6e9906682d4' as `0x${string}`,
    events: [
      {
        signature: signatures.mingoMartAuctionSettledSignature,
        name: 'AuctionSettled',
        saleTitle: 'was won at auction',
        hashIdTarget: 'hashId',
        valueTarget: 'amount',
        sellerTarget: 'owner',
        buyerTarget: 'winner',
      }
    ]
  },
  {
    marketplaceName: 'ittybits Marketplace',
    marketplaceUrl: 'https://ittybits.xyz',
    address: '0xa8Ee53258865c55a521727127D8a64c414163D36' as `0x${string}`,
    events: [
      {
        signature: signatures.ittybitsSaleSignature,
        name: 'IttybitBought',
        hashIdTarget: 'ittybitId',
        valueTarget: 'value',
        sellerTarget: 'fromAddress',
        buyerTarget: 'toAddress',
      }
    ]
  }
];
