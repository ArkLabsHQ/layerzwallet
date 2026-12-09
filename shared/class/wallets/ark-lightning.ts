/**
 * Pinned like Arkade Wallet (`src/lib/beta-solver.card.json`): this solver is not in the
 * registry. Advertised fee and bounds are not the quote; the RFQ is.
 * Later, read bounds from `client.markets()` for `arkade:bitcoin/slip44:0` <> `bolt11:bitcoin/slip44:0`.
 */
export const ARKADE_LIGHTNING_SOLVER_CARD = {
  version: 0,
  name: 'beta-solver',
  discovery_pubkey: '66422c952f8dcb96e4d0c3f049cd1e265b8461b916d9913c65c2494b64b4e3ce',
  transports: {
    nostr: {
      relays: ['wss://nostr.arkade.sh'],
    },
  },
  markets: [
    {
      base_asset: { id: 'arkade:bitcoin/slip44:0', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      quote_asset: { id: 'bolt11:bitcoin/slip44:0', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      fee_bps: 35,
      min_base_amount: '335',
      max_base_amount: '400000',
      min_quote_amount: '335',
      max_quote_amount: '400000',
    },
    {
      base_asset: { id: 'arkade:bitcoin/slip44:0', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      quote_asset: { id: 'bitcoin:bitcoin/slip44:0', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      fee_bps: 40,
      fee_flat: '3000',
      min_base_amount: '0',
      max_base_amount: '0',
      min_quote_amount: '10000',
      max_quote_amount: '500000',
    },
  ],
  sig: 'c12c6b198c5445ab9205a1e5369058c381cc6e945045715ad39beb73c500b2f2b92b5750c7331958fc49683c81a66e95bdf9eda3b27605907b2e9acf658c5ab7',
} as const;

const lightningMarket = ARKADE_LIGHTNING_SOLVER_CARD.markets.find((market) => market.quote_asset.id === 'bolt11:bitcoin/slip44:0');
if (!lightningMarket) throw new Error('pinned solver card has no lightning market');

export const ARKADE_LIGHTNING_MIN_SATS = Number(lightningMarket.min_base_amount);
export const ARKADE_LIGHTNING_MAX_SATS = Number(lightningMarket.max_base_amount);
