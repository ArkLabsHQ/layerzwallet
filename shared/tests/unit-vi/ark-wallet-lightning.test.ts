import assert from 'assert';
import { test, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import { LIGHTNING_SEND_UNAVAILABLE_MESSAGE } from '../../class/wallets/ark-lightning';
import { ArkWallet, LIGHTNING_RECEIVE_UNAVAILABLE_MESSAGE } from '../../class/wallets/ark-wallet';
import { IStorage } from '../../types/IStorage';

// Boltz is gone; the SDK Wallet and the swap client are stubbed so init() and balance reads run
// without a server or a solver.
const { walletCreateMock, createSwapClientMock } = vi.hoisted(() => ({ walletCreateMock: vi.fn(), createSwapClientMock: vi.fn() }));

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

const swapClientStub = () => ({ ready: Promise.resolve(), [Symbol.asyncDispose]: vi.fn().mockResolvedValue(undefined) });

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const walletStub = {
  dispose: vi.fn().mockResolvedValue(undefined),
  restore: vi.fn().mockResolvedValue(undefined),
  clearSyncCursor: vi.fn().mockResolvedValue(undefined),
  getContractManager: vi.fn().mockResolvedValue({ getContracts: vi.fn().mockResolvedValue([]) }),
  getBalance: vi.fn().mockResolvedValue({ available: 42, recoverable: 0, assets: [] }),
  assetManager: { getAssetDetails: vi.fn() },
};

test('receiving over Lightning still rejects with a clear message (step 3), before and after init', async () => {
  const w = new ArkWallet();
  const receiveUnavailable = (error: Error) => error.message === LIGHTNING_RECEIVE_UNAVAILABLE_MESSAGE;

  await assert.rejects(w.createLightningInvoice(1000, 'memo'), receiveUnavailable);
  await assert.rejects(w.isInvoicePaid('lnbc1invoice'), receiveUnavailable);
  await assert.rejects(w.isInvoicePaidByHash('a'.repeat(64)), receiveUnavailable);
  // no swap client before init(): sending is unavailable too
  await assert.rejects(w.payLightningInvoice('lnbc1invoice'), (error: Error) => error.message === LIGHTNING_SEND_UNAVAILABLE_MESSAGE);
  assert.strictEqual(w.allowLightning(), false);

  // limits stay readable, and never throw, so the Lightning screens keep rendering
  const limits = await w.fetchLightningLimits();
  assert.ok(limits.send.minSat > 0);
  assert.ok(limits.receive.minSat > 0);

  walletCreateMock.mockResolvedValue(walletStub);
  createSwapClientMock.mockReturnValue(swapClientStub());
  w.setSecret(TEST_MNEMONIC);
  await w.init({ setItem: async () => {}, getItem: async () => undefined } as unknown as IStorage);
  assert.strictEqual(w.allowLightning(), true);
  await assert.rejects(w.createLightningInvoice(1000, 'memo'), receiveUnavailable);
  await assert.rejects(w.isInvoicePaidByHash('a'.repeat(64)), receiveUnavailable);
});

test('init and a balance read leave stored Boltz swap rows byte-identical', async () => {
  walletCreateMock.mockResolvedValue(walletStub);
  createSwapClientMock.mockReturnValue(swapClientStub());

  // same namespace ArkWallet derives for the default server and account 0
  const namespace = `ark-sdk-v2:${bytesToHex(sha256('https://mutinynet.arkade.sh')).slice(0, 16)}:account_0`;
  const swapRows: Record<string, string> = {
    [`${namespace}:swaps:reverse`]: JSON.stringify([{ id: 'rev1', type: 'reverse', status: 'invoice.settled', createdAt: 1756199879000, response: { invoice: 'lnbc5u1p5ddkvz' } }]),
    [`${namespace}:swaps:submarine`]: JSON.stringify([{ id: 'sub1', type: 'submarine', status: 'invoice.pending', createdAt: 1756199879000, invoice: 'lnbc19u1p5dd0qv', redeemScript: '0020abcd' }]),
    [`${namespace}:swaps:chain`]: '[]',
  };

  const cache: Record<string, string> = { ...swapRows };
  const storage: IStorage = {
    async setItem(key: string, value: string) {
      cache[key] = value;
    },
    async getItem(key: string) {
      return cache[key];
    },
  };

  const w = new ArkWallet();
  w.setSecret(TEST_MNEMONIC);
  await w.init(storage);

  // the SDK is wired without any swap repository, with the 0.5 provider name
  const config = walletCreateMock.mock.calls[0][0];
  assert.ok(config.storage.walletRepository);
  assert.ok(config.storage.contractRepository);
  assert.ok(!('swapRepository' in config.storage));
  assert.ok(config.operatorProvider);
  assert.ok(!config.arkProvider);

  assert.strictEqual(await w.getOffchainBalance(), 42);

  for (const [key, value] of Object.entries(swapRows)) {
    assert.strictEqual(cache[key], value, `${key} must stay untouched for the step 6 refund`);
  }
});

test('getOffchainBalance returns available + recoverable, not available alone (decision 6)', async () => {
  walletCreateMock.mockResolvedValue({
    ...walletStub,
    getBalance: vi.fn().mockResolvedValue({ available: 40, recoverable: 2, assets: [] }),
  });

  createSwapClientMock.mockReturnValue(swapClientStub());
  const cache: Record<string, string> = {};
  const storage: IStorage = {
    async setItem(key: string, value: string) {
      cache[key] = value;
    },
    async getItem(key: string) {
      return cache[key];
    },
  };

  const w = new ArkWallet();
  w.setSecret(TEST_MNEMONIC);
  await w.init(storage);

  // 40 available + 2 recoverable; a regression to `balance.available` returns 40 and fails here
  assert.strictEqual(await w.getOffchainBalance(), 42);
});
