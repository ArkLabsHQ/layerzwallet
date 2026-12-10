import assert from 'assert';
import { LnurlError, LnurlTimeoutError, LnurlTransportError, type PayRequest } from '@arkade-os/lnurl-client';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import bolt11 from 'bolt11';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  DEFAULT_RECEIVE_LIMITS,
  ISSUED_INVOICE_RETENTION_MS,
  LIGHTNING_RECEIVE_TIMEOUT_MESSAGE,
  LIGHTNING_RECEIVE_UNAVAILABLE_MESSAGE,
  LNURL_INVOICE_TIMEOUT_MS,
  LNURL_INVOICES_KEY,
  LNURL_READ_TIMEOUT_MS,
  LnurlInvoiceStore,
  type IssuedInvoice,
} from '../../class/wallets/ark-lnurl-receive';
import { ArkStorageReadError, NamespacedStorage } from '../../class/wallets/ark-namespaced-storage';
import { ArkWallet, setArkadeLightningEnabled } from '../../class/wallets/ark-wallet';
import { NETWORK_ARK, NETWORK_ARK_MUTINYNET } from '../../types/networks';
import { IStorage } from '../../types/IStorage';

// The SDK wallet, the swap client, the LNURL facade and the LNURL client are all faked: these
// tests pin how ArkWallet drives the receiver and the server, not the LNURL protocol itself.
const { walletCreateMock, createSwapClientMock, arkadeLnurlMock, createLnurlClientMock } = vi.hoisted(() => ({
  walletCreateMock: vi.fn(),
  createSwapClientMock: vi.fn(),
  arkadeLnurlMock: vi.fn(),
  createLnurlClientMock: vi.fn(),
}));

vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/sdk')>();
  return {
    ...actual,
    Wallet: class extends actual.Wallet {
      static create = walletCreateMock;
    },
  };
});

vi.mock('@arkade-os/swap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/swap')>();
  return { ...actual, createSwapClient: createSwapClientMock };
});

vi.mock('@arkade-os/lnurl-client/arkade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/lnurl-client/arkade')>();
  return { ...actual, arkadeLnurl: arkadeLnurlMock };
});

vi.mock('@arkade-os/lnurl-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/lnurl-client')>();
  return { ...actual, createLnurlClient: createLnurlClientMock };
});

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NODE_KEY = 'e126f68f7eafcc8b74f54d269fe206be715000f94dac067d1c04a8ca3b2db734';
const SIGNET = { bech32: 'tbs', pubKeyHash: 0x6f, scriptHash: 0xc4, validWitnessVersions: [0, 1] };
const ARK_ADDRESS = 'ark1-address-a';

const namespaceOf = (serverUrl: string, account = 0) => `ark-sdk-v2:${bytesToHex(sha256(serverUrl)).slice(0, 16)}:account_${account}`;
const MAINNET_NS = namespaceOf('https://arkade.computer');
const INVOICES_KEY = `${MAINNET_NS}:${LNURL_INVOICES_KEY}`;

let hashCounter = 0;
const nextHash = () => (++hashCounter).toString(16).padStart(64, '0');

/** A real, signed BOLT11. */
const makeInvoice = ({ sats = 1000, network = 'bitcoin', timestamp = Math.floor(Date.now() / 1000), expiry = 3600, paymentHash = nextHash() } = {}): string => {
  const encoded = bolt11.encode({
    ...(network === 'mutinynet' ? { network: SIGNET } : {}),
    satoshis: sats,
    timestamp,
    tags: [
      { tagName: 'payment_hash', data: paymentHash },
      { tagName: 'payment_secret', data: '11'.repeat(32) },
      { tagName: 'description', data: 'Arkade LNURL Receive' },
      { tagName: 'expire_time', data: expiry },
    ],
  });
  return bolt11.sign(encoded, NODE_KEY).paymentRequest!;
};

const hashOf = (invoice: string, network = 'bitcoin') => String(bolt11.decode(invoice, network === 'mutinynet' ? SIGNET : undefined).tagsObject.payment_hash);

const makePayRequest = (overrides: Partial<PayRequest> = {}): PayRequest => ({
  tag: 'payRequest',
  callback: 'https://lnurl.arkade.sh/lnurl/0123/callback',
  minSendable: 330_000,
  maxSendable: 400_000_000,
  metadata: '[["text/plain","Arkade LNURL Receive"]]',
  paymentOptions: [
    { id: 'arkade', type: 'arkade', verifiable: true },
    { id: 'lightning', type: 'lightning', verifiable: true },
  ],
  receiveAmountAllowed: true,
  source: { url: 'https://lnurl.arkade.sh/lnurl/0123', surface: 'address' },
  ...overrides,
});

const makeReceiver = (payRequest: PayRequest = makePayRequest()) => ({
  handle: 'nameless-1',
  lightningAddress: undefined,
  lnurl: 'LNURL1NAMELESS',
  payRequest: vi.fn(async () => payRequest),
  payments: vi.fn(),
  sync: vi.fn(),
  upgrade: vi.fn(async () => {
    throw new Error('upgrade must never be called');
  }),
});

/** One facade per arkadeLnurl() call; `owned` adopts `ownedReceiver` (none when `owns` is false), `claim` claims `claimed`. */
const makeFacades = ({ owns = true, ownedReceiver = makeReceiver(), claimed = makeReceiver() } = {}) => {
  const owned = vi.fn(async (_opts?: unknown) => (owns ? ownedReceiver : undefined));
  const claim = vi.fn(async (_opts?: unknown) => claimed);
  arkadeLnurlMock.mockImplementation(() => ({ owned, claim }));
  return { owned, claim, ownedReceiver, claimed };
};

/** The LNURL client double: `requestInvoice` mints a real BOLT11 for the asked amount (fee 0.4%). */
const makeLnurlClient = ({ network = 'bitcoin' } = {}) => {
  const client = {
    requestInvoice: vi.fn(async (_payRequest: PayRequest, opts: { amountSat: number }) => {
      const pr = makeInvoice({ sats: opts.amountSat, network });
      const msat = opts.amountSat * 1000;
      const receive = Math.floor((opts.amountSat * 996) / 1000) * 1000;
      return {
        kind: 'bolt11',
        pr,
        verify: `https://lnurl.arkade.sh/lnurl/verify/${hashOf(pr, network)}`,
        paymentQuote: {
          requested: { amount: String(msat), unit: 'msat' },
          payment: { amount: String(msat), unit: 'msat' },
          receive: { amount: String(receive), unit: 'msat' },
          fees: [{ name: 'solver', amount: { amount: String(msat - receive), unit: 'msat' } }],
        },
      } as any;
    }),
    pollVerify: vi.fn(async (_verify: string, _opts?: unknown): Promise<any> => {
      throw new LnurlTimeoutError('Verify timed out after 0ms');
    }),
  };
  createLnurlClientMock.mockReturnValue(client);
  return client;
};

type MapStorage = IStorage & { cache: Record<string, string>; setItem: ReturnType<typeof vi.fn> };

const makeStorage = (initial: Record<string, string> = {}): MapStorage => {
  const cache: Record<string, string> = { ...initial };
  return {
    cache,
    setItem: vi.fn(async (key: string, value: string) => {
      cache[key] = value;
    }),
    async getItem(key: string) {
      return cache[key];
    },
  } as unknown as MapStorage;
};

const makeWalletStub = (address = ARK_ADDRESS) => ({
  identity: { signMessage: vi.fn(), compressedPublicKey: vi.fn() },
  getAddress: vi.fn(async () => address),
  getBoardingAddress: vi.fn(async () => 'bc1p-boarding'),
  dispose: vi.fn().mockResolvedValue(undefined),
  restore: vi.fn().mockResolvedValue(undefined),
  clearSyncCursor: vi.fn().mockResolvedValue(undefined),
  getBalance: vi.fn().mockResolvedValue({ available: 40, recoverable: 2, assets: [] }),
  assetManager: { getAssetDetails: vi.fn() },
});

const makeSwapClient = () => ({
  ready: Promise.resolve(),
  swaps: vi.fn(async () => []),
  markets: vi.fn(async () => []),
  pay: vi.fn(),
  onUpdate: vi.fn(() => () => undefined),
  [Symbol.asyncDispose]: vi.fn(async () => undefined),
});

const makeWallet = async ({
  storage = makeStorage(),
  network = NETWORK_ARK as typeof NETWORK_ARK | typeof NETWORK_ARK_MUTINYNET,
  walletStub = makeWalletStub(),
  swapClient = makeSwapClient(),
} = {}) => {
  walletCreateMock.mockResolvedValue(walletStub);
  createSwapClientMock.mockReturnValue(swapClient);
  const w = new ArkWallet();
  w.setSecret(TEST_MNEMONIC);
  w.setArkadeNetwork(network);
  await w.init(storage);
  return { w, storage, walletStub, swapClient };
};

const storedInvoices = (storage: MapStorage, key = INVOICES_KEY): IssuedInvoice[] => JSON.parse(storage.cache[key] ?? '[]');

beforeEach(() => {
  walletCreateMock.mockReset();
  createSwapClientMock.mockReset();
  arkadeLnurlMock.mockReset();
  createLnurlClientMock.mockReset();
  setArkadeLightningEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
  setArkadeLightningEnabled(true);
});

// ---------------------------------------------------------------------------
// Receiver
// ---------------------------------------------------------------------------

test('an owned receiver is adopted with a refresh, bound to the Arkade address only, on the network server', async () => {
  const { owned, claim, ownedReceiver } = makeFacades();
  makeLnurlClient();
  const { w, walletStub } = await makeWallet();

  await w.createLightningInvoice(1000, 'memo');

  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 1);
  assert.deepStrictEqual(arkadeLnurlMock.mock.calls[0][0], { identity: walletStub.identity, arkadeAddress: ARK_ADDRESS, baseUrl: 'https://lnurl.arkade.sh' });
  assert.ok(!('boardingAddress' in arkadeLnurlMock.mock.calls[0][0]), 'no boarding address: no onchain rail');
  assert.ok(!('wallet' in arkadeLnurlMock.mock.calls[0][0]));
  assert.strictEqual(walletStub.getBoardingAddress.mock.calls.length, 0);
  assert.deepStrictEqual(owned.mock.calls, [[{ refresh: true }]]);
  assert.strictEqual(claim.mock.calls.length, 0);
  assert.strictEqual(ownedReceiver.payRequest.mock.calls.length, 1);
  assert.strictEqual(ownedReceiver.upgrade.mock.calls.length, 0);
});

test('mutinynet uses its own LNURL server', async () => {
  makeFacades();
  makeLnurlClient({ network: 'mutinynet' });
  const { w } = await makeWallet({ network: NETWORK_ARK_MUTINYNET });

  const { invoice } = await w.createLightningInvoice(1000, 'memo');

  assert.strictEqual(arkadeLnurlMock.mock.calls[0][0].baseUrl, 'https://lnurl.mutinynet.arkade.sh');
  assert.ok(invoice.startsWith('lntbs'));
});

test('without an owned receiver, a nameless one is claimed, and upgrade is never called', async () => {
  const { owned, claim, claimed } = makeFacades({ owns: false });
  makeLnurlClient();
  const { w } = await makeWallet();

  await w.createLightningInvoice(1000, 'memo');
  await w.fetchLightningLimits();

  assert.strictEqual(owned.mock.calls.length, 1);
  assert.deepStrictEqual(claim.mock.calls, [[{ nameless: true }]]);
  assert.strictEqual(claimed.upgrade.mock.calls.length, 0);
});

test('concurrent callers share one claim', async () => {
  const { owned, claim } = makeFacades({ owns: false });
  makeLnurlClient();
  const { w } = await makeWallet();

  await Promise.all([w.createLightningInvoice(1000, 'a'), w.createLightningInvoice(2000, 'b'), w.fetchLightningLimits()]);

  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 1);
  assert.strictEqual(owned.mock.calls.length, 1);
  assert.strictEqual(claim.mock.calls.length, 1);
});

test('a failed claim is not cached: the next call claims again', async () => {
  const { claim } = makeFacades({ owns: false });
  claim.mockRejectedValueOnce(new LnurlError('Too many requests', { httpStatus: 429 }));
  makeLnurlClient();
  const { w, storage } = await makeWallet();

  await assert.rejects(w.createLightningInvoice(1000, 'memo'), /Too many requests/);
  assert.strictEqual(storage.cache[INVOICES_KEY], undefined);

  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(claim.mock.calls.length, 2);
  assert.strictEqual(storedInvoices(storage).length, 1);
});

test('a new Arkade address re-binds', async () => {
  const { owned } = makeFacades();
  makeLnurlClient();
  const walletStub = makeWalletStub();
  const { w } = await makeWallet({ walletStub });

  await w.createLightningInvoice(1000, 'memo');
  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 1, 'same address: the receiver is reused');

  walletStub.getAddress.mockResolvedValue('ark1-address-b');
  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 2);
  assert.strictEqual(arkadeLnurlMock.mock.calls[1][0].arkadeAddress, 'ark1-address-b');
  assert.deepStrictEqual(owned.mock.calls[1], [{ refresh: true }]);
});

test('dispose() and an account switch reset the receiver', async () => {
  makeFacades();
  makeLnurlClient();
  const { w, storage } = await makeWallet();

  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 1);

  // account switch: init() again on the same instance
  w.setAccountNumber(1);
  await w.init(storage);
  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 2);
  // each account keeps its own store
  assert.strictEqual(storedInvoices(storage, `${namespaceOf('https://arkade.computer', 1)}:${LNURL_INVOICES_KEY}`).length, 1);
  assert.strictEqual(storedInvoices(storage).length, 1);

  await w.dispose();
  await assert.rejects(w.createLightningInvoice(1000, 'memo'), /not initialized/);
  await assert.rejects(w.isInvoicePaidByHash('ab'.repeat(32)), /not initialized/);
});

test('init() and the balance read never touch the LNURL server', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w } = await makeWallet();

  assert.strictEqual(await w.getOffchainBalance(), 42);
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 0);
  assert.strictEqual(createLnurlClientMock.mock.calls.length, 0);
  assert.strictEqual(client.requestInvoice.mock.calls.length, 0);
});

test('a send never claims a receiver: it reads only the send limits', async () => {
  makeFacades();
  makeLnurlClient();
  const { w, swapClient } = await makeWallet();
  swapClient.pay.mockRejectedValue(new Error('stop here'));

  await assert.rejects(w.payLightningInvoice(makeInvoice()), /stop here/);
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 0);
});

test('with Lightning switched off (extension background), nothing is claimed or asked', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const storage = makeStorage();
  const unpaid: IssuedInvoice = { paymentHash: 'cd'.repeat(32), bolt11: 'lnbc1x', verify: 'https://v', amountSat: 1, createdAt: 0, expiresAt: Date.now() + 60_000 };
  storage.cache[INVOICES_KEY] = JSON.stringify([unpaid]);
  setArkadeLightningEnabled(false);
  const { w } = await makeWallet({ storage });

  await assert.rejects(w.createLightningInvoice(1000, 'memo'), (error: Error) => error.message === LIGHTNING_RECEIVE_UNAVAILABLE_MESSAGE);
  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { ...DEFAULT_RECEIVE_LIMITS, maxZeroConfSat: 0 });
  assert.strictEqual(await w.isInvoicePaidByHash(unpaid.paymentHash), false);
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 0);
  assert.strictEqual(client.pollVerify.mock.calls.length, 0);
});

// ---------------------------------------------------------------------------
// createLightningInvoice
// ---------------------------------------------------------------------------

test('the lightning option is chosen, for the typed amount, and the row is stored', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();

  const { invoice, serviceFeeSat } = await w.createLightningInvoice(1000, 'please pay');

  assert.strictEqual(client.requestInvoice.mock.calls.length, 1);
  assert.deepStrictEqual(client.requestInvoice.mock.calls[0][1], { amountSat: 1000, paymentOption: 'lightning' });
  assert.ok(invoice.startsWith('lnbc10u'));
  // 0.4% of 1,000: the invoice is for the typed amount and 996 sat land in the wallet
  assert.strictEqual(serviceFeeSat, 4);

  const [row] = storedInvoices(storage);
  assert.strictEqual(row.paymentHash, hashOf(invoice));
  assert.strictEqual(row.bolt11, invoice.toLowerCase());
  assert.strictEqual(row.amountSat, 1000);
  assert.ok(row.verify.endsWith(`/verify/${row.paymentHash}`));
  assert.ok(row.expiresAt > row.createdAt);
  assert.ok(Math.abs(row.expiresAt - (row.createdAt + 3_600_000)) < 2000);
  assert.strictEqual(row.paid, undefined);
});

test('no quote from the server: the fee is 0', async () => {
  makeFacades();
  const client = makeLnurlClient();
  client.requestInvoice.mockImplementationOnce(async (_p, opts) => {
    const pr = makeInvoice({ sats: opts.amountSat });
    return { kind: 'bolt11', pr, verify: 'https://lnurl.arkade.sh/lnurl/verify/x' };
  });
  const { w } = await makeWallet();
  assert.strictEqual((await w.createLightningInvoice(1000, 'memo')).serviceFeeSat, 0);
});

test('no available lightning option gives the receive message, and nothing is requested', async () => {
  const variants: PayRequest['paymentOptions'][] = [
    [{ id: 'arkade', type: 'arkade' }],
    [
      { id: 'arkade', type: 'arkade' },
      { id: 'lightning', type: 'lightning', available: false },
    ],
  ];
  for (const paymentOptions of variants) {
    makeFacades({ ownedReceiver: makeReceiver(makePayRequest({ paymentOptions })) });
    const client = makeLnurlClient();
    const { w, storage } = await makeWallet();
    await assert.rejects(w.createLightningInvoice(1000, 'memo'), (error: Error) => error.message === LIGHTNING_RECEIVE_UNAVAILABLE_MESSAGE);
    assert.strictEqual(client.requestInvoice.mock.calls.length, 0);
    assert.strictEqual(storage.cache[INVOICES_KEY], undefined);
  }
});

test('a payRequest without options is asked without one', async () => {
  makeFacades({ ownedReceiver: makeReceiver(makePayRequest({ paymentOptions: undefined })) });
  const client = makeLnurlClient();
  const { w } = await makeWallet();
  await w.createLightningInvoice(1000, 'memo');
  assert.deepStrictEqual(client.requestInvoice.mock.calls[0][1], { amountSat: 1000 });
});

const badAnswers: [string, (amountSat: number) => unknown, RegExp][] = [
  ['an invoice for another network', (sats) => ({ kind: 'bolt11', pr: makeInvoice({ sats, network: 'mutinynet' }), verify: 'https://v' }), /another network/],
  ['an invoice for another amount', (sats) => ({ kind: 'bolt11', pr: makeInvoice({ sats: sats + 1 }), verify: 'https://v' }), /for 1001 sat instead of 1000 sat/],
  ['an expired invoice', (sats) => ({ kind: 'bolt11', pr: makeInvoice({ sats, timestamp: Math.floor(Date.now() / 1000) - 7200 }), verify: 'https://v' }), /expired/],
  ['an invoice that does not decode', () => ({ kind: 'bolt11', pr: 'lnbc1notaninvoice', verify: 'https://v' }), /not a valid Lightning invoice/],
  ['an invoice with no verify URL', (sats) => ({ kind: 'bolt11', pr: makeInvoice({ sats }) }), /cannot track/],
  ['a destination instead of an invoice', () => ({ kind: 'destination', paymentOption: 'arkade', paymentDestination: 'ark1x' }), /did not return a Lightning invoice/],
];

for (const [name, answer, message] of badAnswers) {
  test(`refuses ${name}, storing nothing`, async () => {
    makeFacades();
    const client = makeLnurlClient();
    client.requestInvoice.mockImplementationOnce(async (_p, opts) => answer(opts.amountSat) as any);
    const { w, storage } = await makeWallet();
    await assert.rejects(w.createLightningInvoice(1000, 'memo'), message);
    assert.strictEqual(storage.cache[INVOICES_KEY], undefined);
  });
}

test('an invoice without a payment hash is refused', async () => {
  makeFacades();
  makeLnurlClient();
  const { w } = await makeWallet();
  const realDecode = bolt11.decode;
  const spy = vi.spyOn(bolt11, 'decode').mockImplementation((invoice, network) => {
    const decoded = realDecode(invoice, network);
    return { ...decoded, tagsObject: { ...decoded.tagsObject, payment_hash: undefined } };
  });
  try {
    await assert.rejects(w.createLightningInvoice(1000, 'memo'), /no payment hash/);
  } finally {
    spy.mockRestore();
  }
});

test('the row is stored before the invoice is returned: a failed save fails the call', async () => {
  makeFacades();
  makeLnurlClient();
  const storage = makeStorage();
  const { w } = await makeWallet({ storage });
  storage.setItem.mockImplementation(async (key: string, value: string) => {
    if (key === INVOICES_KEY) throw new Error('disk full');
    storage.cache[key] = value;
  });
  await assert.rejects(w.createLightningInvoice(1000, 'memo'), /disk full/);
});

test('a bad amount is refused before the server is asked', async () => {
  makeFacades();
  makeLnurlClient();
  const { w } = await makeWallet();
  for (const amount of [0, -1, 1.5, NaN]) await assert.rejects(w.createLightningInvoice(amount, 'memo'), /whole number of sats/);
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 0);
});

/** Whether `promise` has settled, without waiting on it. */
const settledYet = async (promise: Promise<unknown>) => {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  await Promise.resolve();
  return settled;
};

test('a hung requestInvoice rejects after the invoice timeout, storing nothing', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();
  client.requestInvoice.mockReturnValueOnce(new Promise(() => undefined));

  vi.useFakeTimers();
  const created = w.createLightningInvoice(1000, 'memo');
  const rejected = assert.rejects(created, (error: Error) => error.message === LIGHTNING_RECEIVE_TIMEOUT_MESSAGE);
  await vi.advanceTimersByTimeAsync(LNURL_INVOICE_TIMEOUT_MS - 1);
  assert.strictEqual(await settledYet(created), false, 'still waiting just before the timeout');
  await vi.advanceTimersByTimeAsync(1);
  await rejected;

  assert.strictEqual(client.requestInvoice.mock.calls.length, 1);
  assert.strictEqual(storage.cache[INVOICES_KEY], undefined);

  // an answer in time clears the timer
  await w.createLightningInvoice(1000, 'memo');
  assert.strictEqual(vi.getTimerCount(), 0, 'no timer left behind');
  assert.strictEqual(storedInvoices(storage).length, 1);
});

test('a hung claim rejects after the invoice timeout; the next call reuses the claim that finished late', async () => {
  const { claim, claimed } = makeFacades({ owns: false });
  let finishClaim: (receiver: typeof claimed) => void = () => undefined;
  claim.mockReturnValueOnce(new Promise((resolve) => (finishClaim = resolve)));
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();

  vi.useFakeTimers();
  const created = w.createLightningInvoice(1000, 'memo');
  const rejected = assert.rejects(created, (error: Error) => error.message === LIGHTNING_RECEIVE_TIMEOUT_MESSAGE);
  await vi.advanceTimersByTimeAsync(LNURL_INVOICE_TIMEOUT_MS);
  await rejected;
  assert.strictEqual(client.requestInvoice.mock.calls.length, 0);
  assert.strictEqual(storage.cache[INVOICES_KEY], undefined);

  // the timeout didn't abort the shared claim: it finishes late
  finishClaim(claimed);
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();

  const { invoice } = await w.createLightningInvoice(2000, 'memo');
  assert.strictEqual(claim.mock.calls.length, 1, 'no second claim');
  // the timed-out call went on to mint once the claim finished; that invoice is never stored
  assert.strictEqual(client.requestInvoice.mock.calls.length, 2);
  assert.deepStrictEqual(
    storedInvoices(storage).map((r) => r.bolt11),
    [invoice.toLowerCase()]
  );
});

test('an unreadable store fails before the receiver or the server is touched', async () => {
  makeFacades({ owns: false });
  const client = makeLnurlClient();
  const storage = makeStorage({ [INVOICES_KEY]: '{not json' });
  const { w } = await makeWallet({ storage });

  await assert.rejects(w.createLightningInvoice(1000, 'memo'), ArkStorageReadError);
  assert.strictEqual(arkadeLnurlMock.mock.calls.length, 0, 'no claim');
  assert.strictEqual(client.requestInvoice.mock.calls.length, 0, 'nothing minted');
  assert.strictEqual(storage.cache[INVOICES_KEY], '{not json');
});

// ---------------------------------------------------------------------------
// Paid checks
// ---------------------------------------------------------------------------

test('settled: true, stored with its preimage, and still true from a new ArkWallet over the same storage', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();
  const { invoice } = await w.createLightningInvoice(1000, 'memo');
  const hash = hashOf(invoice);

  assert.strictEqual(await w.isInvoicePaid(invoice), false);
  assert.deepStrictEqual(client.pollVerify.mock.calls[0], [storedInvoices(storage)[0].verify, { timeoutMs: 0, expect: { pr: invoice.toLowerCase() } }]);

  client.pollVerify.mockResolvedValueOnce({ kind: 'bolt11', settled: true, preimage: 'ee'.repeat(32), pr: invoice });
  assert.strictEqual(await w.isInvoicePaid(invoice.toUpperCase()), true);
  assert.deepStrictEqual(
    storedInvoices(storage).map(({ paid, preimage }) => ({ paid, preimage })),
    [{ paid: true, preimage: 'ee'.repeat(32) }]
  );

  // a restart
  const calls = client.pollVerify.mock.calls.length;
  const { w: restarted } = await makeWallet({ storage });
  assert.strictEqual(await restarted.isInvoicePaidByHash(hash), true);
  assert.strictEqual(await restarted.isInvoicePaid(invoice), true);
  assert.strictEqual(client.pollVerify.mock.calls.length, calls, 'a stored paid mark needs no request');
});

test('not settled, an error answer, a transport error or a hung server: false', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();
  const { invoice } = await w.createLightningInvoice(1000, 'memo');
  const hash = hashOf(invoice);

  assert.strictEqual(await w.isInvoicePaidByHash(hash), false); // LnurlTimeoutError
  client.pollVerify.mockRejectedValueOnce(new LnurlError('Expired'));
  assert.strictEqual(await w.isInvoicePaidByHash(hash), false);
  client.pollVerify.mockRejectedValueOnce(new LnurlTransportError('fetch failed'));
  assert.strictEqual(await w.isInvoicePaidByHash(hash), false);
  client.pollVerify.mockResolvedValueOnce({ kind: 'bolt11', settled: false, preimage: null, pr: invoice });
  assert.strictEqual(await w.isInvoicePaidByHash(hash), false);

  vi.useFakeTimers();
  client.pollVerify.mockReturnValueOnce(new Promise(() => undefined));
  const hung = w.isInvoicePaidByHash(hash);
  await vi.advanceTimersByTimeAsync(LNURL_READ_TIMEOUT_MS);
  assert.strictEqual(await hung, false);

  assert.strictEqual(storedInvoices(storage)[0].paid, undefined);
});

test('a paid invoice still answers true by hash after it expired and another invoice was saved (MCP)', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();
  const { invoice } = await w.createLightningInvoice(1000, 'memo');
  client.pollVerify.mockResolvedValueOnce({ kind: 'bolt11', settled: true, preimage: 'ee'.repeat(32), pr: invoice });
  assert.strictEqual(await w.isInvoicePaid(invoice), true);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(storedInvoices(storage)[0].expiresAt + 60 * 60_000);
  await w.createLightningInvoice(2000, 'memo');
  assert.strictEqual(storedInvoices(storage).length, 2);

  const calls = client.pollVerify.mock.calls.length;
  assert.strictEqual(await w.isInvoicePaidByHash(hashOf(invoice)), true);
  assert.strictEqual(client.pollVerify.mock.calls.length, calls);
});

test('an unpaid, expired invoice the server reports settled is marked paid on the next check', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet();
  const { invoice } = await w.createLightningInvoice(1000, 'memo');

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(storedInvoices(storage)[0].expiresAt + 60 * 60_000);
  await w.createLightningInvoice(2000, 'memo');

  // nobody polled while it was paid; the verify URL is still asked once it expired
  client.pollVerify.mockResolvedValueOnce({ kind: 'bolt11', settled: true, preimage: 'ee'.repeat(32), pr: invoice });
  assert.strictEqual(await w.isInvoicePaid(invoice), true);
  assert.deepStrictEqual(client.pollVerify.mock.calls.at(-1)?.[1], { timeoutMs: 0, expect: { pr: invoice.toLowerCase() } });
  const row = storedInvoices(storage).find((r) => r.paymentHash === hashOf(invoice));
  assert.strictEqual(row?.paid, true);
  assert.strictEqual(row?.preimage, 'ee'.repeat(32));

  // the server's Expired answer stays false
  const { invoice: other } = await w.createLightningInvoice(3000, 'memo');
  client.pollVerify.mockRejectedValueOnce(new LnurlError('Expired'));
  assert.strictEqual(await w.isInvoicePaid(other), false);
});

test('a stored paid mark answers with no request; an unknown hash or invoice is false with no request', async () => {
  makeFacades();
  const client = makeLnurlClient();
  const storage = makeStorage();
  const paid: IssuedInvoice = { paymentHash: 'ab'.repeat(32), bolt11: 'lnbc1paid', verify: 'https://v', amountSat: 1, createdAt: 0, expiresAt: Date.now() + 60_000, paid: true };
  storage.cache[INVOICES_KEY] = JSON.stringify([paid]);
  const { w } = await makeWallet({ storage });

  assert.strictEqual(await w.isInvoicePaidByHash('AB'.repeat(32)), true);
  assert.strictEqual(await w.isInvoicePaid('LIGHTNING:LNBC1PAID'), true);
  assert.strictEqual(await w.isInvoicePaidByHash('cd'.repeat(32)), false);
  assert.strictEqual(await w.isInvoicePaid(makeInvoice()), false);
  assert.strictEqual(client.pollVerify.mock.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const row = (paymentHash: string, expiresAt: number, extra: Partial<IssuedInvoice> = {}): IssuedInvoice => ({
  paymentHash,
  bolt11: `lnbc1${paymentHash.slice(0, 8)}`,
  verify: `https://lnurl.arkade.sh/lnurl/verify/${paymentHash}`,
  amountSat: 1000,
  createdAt: 0,
  expiresAt,
  ...extra,
});

test('a save keeps rows within the retention window, drops the ones past it, paid or not, and upserts by hash', async () => {
  let now = 1_000;
  const storage = makeStorage();
  const store = new LnurlInvoiceStore(new NamespacedStorage(storage, 'https://arkade.computer', 0), () => now);

  await store.save(row('a'.repeat(64), 2_000, { paid: true }));
  await store.save(row('b'.repeat(64), 5_000));
  await store.save(row('d'.repeat(64), 2_500));
  // all three expired, none past the retention window
  now = 2_000 + ISSUED_INVOICE_RETENTION_MS - 1;
  await store.save(row('e'.repeat(64), now + 9_000));
  assert.deepStrictEqual(
    storedInvoices(storage).map((r) => r.paymentHash[0]),
    ['a', 'b', 'd', 'e']
  );

  // 'a' (paid) and 'd' (unpaid) are now past it
  now = 2_500 + ISSUED_INVOICE_RETENTION_MS;
  await store.save(row('c'.repeat(64), 9_000));
  assert.deepStrictEqual(
    storedInvoices(storage).map((r) => r.paymentHash[0]),
    ['b', 'e', 'c']
  );

  await store.save(row('b'.repeat(64), 6_000));
  await store.markPaid('c'.repeat(64), 'ff');
  assert.deepStrictEqual(
    storedInvoices(storage)
      .filter((r) => r.paymentHash[0] !== 'e')
      .map((r) => [r.paymentHash[0], r.expiresAt, r.paid ?? false]),
    [
      ['b', 6_000, false],
      ['c', 9_000, true],
    ]
  );
});

test('concurrent saves keep every row', async () => {
  const storage = makeStorage();
  const store = new LnurlInvoiceStore(new NamespacedStorage(storage, 'https://arkade.computer', 0));
  const later = Date.now() + 60_000;
  await Promise.all(['1', '2', '3', '4', '5'].map((c) => store.save(row(c.repeat(64), later))));
  assert.strictEqual(storedInvoices(storage).length, 5);
});

test('an unreadable blob throws and keeps its bytes; a malformed row is skipped', async () => {
  for (const blob of ['{not json', '{"rows":[]}']) {
    makeFacades();
    const client = makeLnurlClient();
    const storage = makeStorage({ [INVOICES_KEY]: blob });
    const { w } = await makeWallet({ storage });

    await assert.rejects(w.createLightningInvoice(1000, 'memo'), ArkStorageReadError);
    await assert.rejects(w.isInvoicePaidByHash('ab'.repeat(32)), ArkStorageReadError);
    assert.strictEqual(storage.cache[INVOICES_KEY], blob);
    assert.strictEqual(client.pollVerify.mock.calls.length, 0);
  }

  const good = row('ab'.repeat(32), Date.now() + 60_000, { paid: true });
  const storage = makeStorage({ [INVOICES_KEY]: JSON.stringify([{ paymentHash: 1 }, 'x', good]) });
  const store = new LnurlInvoiceStore(new NamespacedStorage(storage, 'https://arkade.computer', 0));
  assert.deepStrictEqual(await store.get(good.paymentHash), good);
});

test('the Boltz `swaps:*` and the `swap-client:v1:*` rows stay byte-identical', async () => {
  const others: Record<string, string> = {
    [`${MAINNET_NS}:swaps:reverse`]: JSON.stringify([{ id: 'rev1', type: 'reverse', status: 'invoice.settled', response: { invoice: 'lnbc5u1p5ddkvz' } }]),
    [`${MAINNET_NS}:swaps:submarine`]: JSON.stringify([{ id: 'sub1', type: 'submarine', status: 'invoice.pending', invoice: 'lnbc19u1p5dd0qv' }]),
    [`${MAINNET_NS}:swaps:chain`]: '[]',
    [`${MAINNET_NS}:swap-client:v1:records`]: JSON.stringify([{ id: 'swap-1', outcome: 'paid' }]),
    [`${MAINNET_NS}:swap-client:v1:markets`]: JSON.stringify([]),
  };
  makeFacades();
  const client = makeLnurlClient();
  const { w, storage } = await makeWallet({ storage: makeStorage(others) });

  const { invoice } = await w.createLightningInvoice(1000, 'memo');
  client.pollVerify.mockResolvedValueOnce({ kind: 'bolt11', settled: true, preimage: 'ee'.repeat(32), pr: invoice });
  assert.strictEqual(await w.isInvoicePaid(invoice), true);
  await w.fetchLightningLimits();

  for (const [key, value] of Object.entries(others)) assert.strictEqual(storage.cache[key], value, `${key} must stay untouched`);
  const written = new Set(storage.setItem.mock.calls.map(([key]) => key as string));
  for (const key of written) assert.ok(!key.includes(':swaps:'), `${key} is under swaps:`);
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

test('receive limits come from the lightning rail; send limits are unchanged', async () => {
  makeFacades({
    ownedReceiver: makeReceiver(
      makePayRequest({
        paymentOptions: [
          { id: 'arkade', type: 'arkade', maxSendable: 100_000_000_000 },
          { id: 'lightning', type: 'lightning', minSendable: 335_000, maxSendable: 5_000_000_500 },
        ],
      })
    ),
  });
  const { w } = await makeWallet();
  assert.deepStrictEqual(await w.fetchLightningLimits(), {
    receive: { minSat: 335, maxSat: 5_000_000, maxZeroConfSat: 0 },
    send: { minSat: 335, maxSat: 400_000, maxZeroConfSat: 0 },
  });
});

test('on failure the receive limits fall back to the last read, else the defaults, and never throw', async () => {
  const receiver = makeReceiver();
  makeFacades({ ownedReceiver: receiver });
  const { w } = await makeWallet();

  receiver.payRequest.mockRejectedValueOnce(new LnurlTransportError('offline'));
  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { ...DEFAULT_RECEIVE_LIMITS, maxZeroConfSat: 0 });

  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { minSat: 330, maxSat: 400_000, maxZeroConfSat: 0 });
  receiver.payRequest.mockRejectedValueOnce(new LnurlTransportError('offline'));
  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { minSat: 330, maxSat: 400_000, maxZeroConfSat: 0 });

  // no usable lightning rail: the last read too
  receiver.payRequest.mockResolvedValueOnce(makePayRequest({ paymentOptions: [{ id: 'arkade', type: 'arkade' }] }));
  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { minSat: 330, maxSat: 400_000, maxZeroConfSat: 0 });

  // before init and after dispose: the defaults
  assert.deepStrictEqual((await new ArkWallet().fetchLightningLimits()).receive, { ...DEFAULT_RECEIVE_LIMITS, maxZeroConfSat: 0 });
  await w.dispose();
  assert.deepStrictEqual((await w.fetchLightningLimits()).receive, { ...DEFAULT_RECEIVE_LIMITS, maxZeroConfSat: 0 });
});

test('a receive limits read is bounded in time, claim included', async () => {
  const { claim } = makeFacades({ owns: false });
  claim.mockReturnValue(new Promise(() => undefined));
  const { w } = await makeWallet();

  vi.useFakeTimers();
  const limits = w.fetchLightningLimits();
  await vi.advanceTimersByTimeAsync(LNURL_READ_TIMEOUT_MS);
  assert.deepStrictEqual((await limits).receive, { ...DEFAULT_RECEIVE_LIMITS, maxZeroConfSat: 0 });
});

// ---------------------------------------------------------------------------
// Self-payment
// ---------------------------------------------------------------------------

test('paying an invoice this wallet created is refused before quoting, across a restart', async () => {
  makeFacades();
  makeLnurlClient();
  const { w, storage, swapClient } = await makeWallet();
  const { invoice } = await w.createLightningInvoice(1000, 'memo');

  await assert.rejects(w.payLightningInvoice(invoice), /This invoice was created by this wallet/);
  assert.strictEqual(swapClient.pay.mock.calls.length, 0);
  assert.strictEqual(swapClient.swaps.mock.calls.length, 0);

  const restarted = await makeWallet({ storage });
  await assert.rejects(restarted.w.payLightningInvoice(`lightning:${invoice.toUpperCase()}`), /This invoice was created by this wallet/);
  assert.strictEqual(restarted.swapClient.pay.mock.calls.length, 0);
});
