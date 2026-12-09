import assert from 'assert';
import { test } from 'vitest';
import { VHTLCContractHandler, type Contract, type ExtendedVirtualCoin } from '@arkade-os/sdk';
import type { SwapRecord } from '@arkade-os/swap';

import { LayerzAssetSwapRepository, LayerzContractRepository, LayerzWalletRepository, NamespacedStorage } from '../../class/wallets/ark-repositories';
import { htlcSweepIsWaiting, htlcSweepOutput, isHtlcContractType, preimagesFromLegacyBoltzSwaps, unspentHtlcGroups } from '../../class/wallets/ark-htlc-sweep';
import { IStorage } from '../../types/IStorage';

const memoryStorage = (): IStorage => {
  const cache: Record<string, string> = {};
  return {
    async setItem(key: string, value: string) {
      cache[key] = value;
    },
    async getItem(key: string) {
      return cache[key] ?? '';
    },
  };
};

const storageFor = () => new NamespacedStorage(memoryStorage(), 'https://arkade.computer', 0);

const legacyContract = {
  type: 'vhtlc',
  params: { refundLocktime: '800000' },
  script: '5120' + 'ab'.repeat(32),
  address: 'ark1qqqq',
  state: 'active',
  createdAt: 1,
};

test('contract repository keeps a 0.4 HTLC row and treats a missing watch as watched', async () => {
  const storage = storageFor();
  await storage.writeJson('contracts', [legacyContract]);

  const repo = new LayerzContractRepository(storage);
  assert.strictEqual(repo.version, 4);

  const page = await repo.getContractsPage({ type: 'vhtlc', watch: 'watched', scope: 'offchain' }, { limit: 10 });
  assert.strictEqual(page.items.length, 1);
  assert.strictEqual(page.items[0].script, legacyContract.script);
  assert.strictEqual(page.items[0].watch, undefined);
});

test('contract saves do not drop a row written concurrently', async () => {
  const repo = new LayerzContractRepository(storageFor());
  const row = (script: string): Contract => ({ ...legacyContract, script, type: 'default' });

  await Promise.all([repo.saveContract(row('aa')), repo.saveContract(row('bb'))]);

  const page = await repo.getContractsPage(undefined, { limit: 10 });
  assert.deepEqual(page.items.map((contract) => contract.script).sort(), ['aa', 'bb']);
});

const tapLeaf = (): ExtendedVirtualCoin['forfeitTapLeafScript'] => {
  const internalKey = new Uint8Array(32).fill(9);
  return [{ version: 192, internalKey, merklePath: [] }, new Uint8Array([0x51, 0x20, ...internalKey])];
};

const vtxo = (txid: string, value: number): ExtendedVirtualCoin =>
  ({
    txid,
    vout: 0,
    value,
    script: '5120' + '00'.repeat(32),
    createdAt: new Date(1756199879000),
    tapTree: new Uint8Array([1, 2, 3]),
    forfeitTapLeafScript: tapLeaf(),
    proofTapLeafScript: tapLeaf(),
    status: { confirmed: true, block_time: 1756199879 },
    virtualStatus: { state: 'preconfirmed', commitmentTxIds: [] },
    isSpent: false,
    isUnrolled: false,
  }) as ExtendedVirtualCoin;

test('wallet repository pages virtual outputs in outpoint order and merges saves', async () => {
  const repo = new LayerzWalletRepository(storageFor());

  await repo.saveVtxos('ark1', [vtxo('bb', 2), vtxo('aa', 1)]);
  await repo.saveVtxos('ark1', [vtxo('aa', 9)]);

  const page = await repo.getVtxosPage('ark1', { limit: 1 });
  assert.strictEqual(page.items.length, 1);
  assert.strictEqual(page.items[0].txid, 'aa');
  assert.strictEqual(page.items[0].value, 9);
  assert.ok(page.nextCursor);

  const rest = await repo.getVtxosPage('ark1', { limit: 10, after: page.nextCursor });
  assert.strictEqual(rest.items.length, 1);
  assert.strictEqual(rest.items[0].txid, 'bb');
});

test('swap repository inserts a record once and claims funding once', async () => {
  const repo = new LayerzAssetSwapRepository(storageFor());
  const record = { id: 'swap-1', fundingSend: 'unsent' } as SwapRecord;

  const [first, second] = await Promise.all([repo.createSwapRecordIfAbsent(record), repo.createSwapRecordIfAbsent(record)]);
  assert.deepEqual([first, second].sort(), [false, true]);

  assert.strictEqual(await repo.claimSwapFunding('swap-1'), true);
  assert.strictEqual(await repo.claimSwapFunding('swap-1'), false);
  assert.strictEqual((await repo.getSwapRecord('swap-1'))?.fundingSend, 'claimed');
});

test('legacy Boltz rows yield a preimage for each lockup address', () => {
  const preimage = 'ab'.repeat(32);
  const found = preimagesFromLegacyBoltzSwaps([
    [
      { type: 'reverse', preimage, response: { lockupAddress: 'ark1reverse' } },
      { type: 'reverse', preimage: 'nope' },
    ],
    [{ type: 'chain', preimage: 'cd'.repeat(32), response: { claimDetails: { lockupAddress: 'ark1claim' }, lockupDetails: { lockupAddress: 'ark1lock' } } }],
  ]);

  assert.strictEqual(found.get('ark1reverse'), preimage);
  assert.strictEqual(found.get('ark1claim'), 'cd'.repeat(32));
  assert.strictEqual(found.get('ark1lock'), 'cd'.repeat(32));
  assert.strictEqual(found.has('nope'), false);
});

test('HTLC sweep selects unspent vhtlc outputs and retries a shut refund path', () => {
  assert.strictEqual(isHtlcContractType('vhtlc'), true);
  assert.strictEqual(isHtlcContractType('vhtlc-v2'), true);
  assert.strictEqual(isHtlcContractType('default'), false);

  const live = { txid: 'aa', vout: 0, isSpent: false } as ExtendedVirtualCoin;
  const spent = { txid: 'bb', vout: 1, isSpent: true } as ExtendedVirtualCoin;
  const groups = unspentHtlcGroups([
    { contract: { type: 'vhtlc' }, vtxos: [live, spent] },
    { contract: { type: 'default' }, vtxos: [live] },
    { contract: { type: 'vhtlc-v2' }, vtxos: [] },
  ]);

  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].length, 1);
  assert.strictEqual(groups[0][0].txid, 'aa');
  assert.strictEqual(htlcSweepIsWaiting(new Error('vhtlc ab cannot be spent yet: its refund path opens at block 10, now 1')), true);
  assert.strictEqual(htlcSweepIsWaiting(new Error('operator rejected the input')), false);
});

test('an immature VHTLC refund is the SDK wait error, and a zero fee quotes the inputs', () => {
  const contract: Contract = {
    type: 'vhtlc',
    script: 'aa',
    address: 'ark1',
    state: 'active',
    createdAt: 1,
    params: { refundLocktime: '1893456000' },
  };
  assert.throws(
    () => VHTLCContractHandler.assertSpendableNow(undefined as never, contract, { collaborative: true, role: 'sender', currentTime: Date.UTC(2026, 11, 9) }),
    (error: Error) => htlcSweepIsWaiting(error)
  );

  const address = 'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjameenv62wewa6m5ygrjd3aq5h0sknehxs94fmp0wxt7c2trh95hz250tgg544';
  assert.strictEqual(htlcSweepOutput(address, [vtxo('aa', 5000)], {}, 330n)?.amount, 5000n);
  assert.strictEqual(htlcSweepOutput(address, [vtxo('aa', 100)], {}, 330n), undefined);
});
