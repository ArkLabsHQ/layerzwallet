/**
 * Solver card shipped with the build, the same way Arkade Wallet does it
 * (`src/lib/swapMarkets.ts`, `src/lib/beta-solver.card.json`).
 *
 * The Arkade Labs Lightning solver is not in the public registry, so without
 * this pin the Arkade ↔ Lightning corridor does not exist. The card carries its
 * own rendezvous (pubkey and Nostr relays); there is no URL to point at. It is
 * mainnet-only: the pubkey and relay are the production solver's.
 *
 * The card is the solver's own `cli card` output, signature included. Pinning
 * it is a trust decision. Arkade Wallet does not verify the signature itself.
 *
 * Later, bounds should come from `client.markets()` filtered to the pair
 * `arkade:bitcoin/slip44:0` <> `bolt11:bitcoin/slip44:0`, not from the first
 * market on this card. The wallet does not do that yet, so neither do we.
 *
 * Source: https://github.com/arkade-os/wallet/blob/master/src/lib/beta-solver.card.json
 */
export const ARK_LIGHTNING_SOLVER_CARD = {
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
      fee_bps: 30,
      min_base_amount: '500',
      max_base_amount: '100000',
      min_quote_amount: '500',
      max_quote_amount: '100000',
    },
  ],
  sig: '7f41233b597eaeb7f697cc1d66a7841df5f262e7977f3a40b00598a68cb34cacf17854a7cf6d86277ad4ba2b364cf1e89185d13f62c57d2db5e4d11367dcbbd4',
} as const;

const lightningMarket = ARK_LIGHTNING_SOLVER_CARD.markets[0];

/** Card bounds, in sats. Receive uses the base leg; send uses the quote leg. They match on this card. */
export const ARK_LIGHTNING_MIN_SATS = Number(lightningMarket.min_base_amount);
export const ARK_LIGHTNING_MAX_SATS = Number(lightningMarket.max_base_amount);
