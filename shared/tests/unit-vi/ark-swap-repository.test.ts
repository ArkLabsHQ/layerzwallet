import assert from 'assert';
import { MAX_PAGE_SIZE } from '@arkade-os/sdk';
import { InMemoryAssetSwapRepository, type AssetSwap, type AssetSwapRepository, type MarketsCacheEntry, type SwapRecord } from '@arkade-os/swap';
import type { RfqSwapRecord } from '@arkade-os/swap/protocol';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { test } from 'vitest';

import { ArkStorageReadError, NamespacedStorage } from '../../class/wallets/ark-namespaced-storage';
import { LayerzAssetSwapRepository, SWAP_STORAGE_KEYS } from '../../class/wallets/ark-swap-repository';
import { IStorage } from '../../types/IStorage';

const SERVER_URL = 'https://arkade.computer';
const NAMESPACE = `ark-sdk-v2:${bytesToHex(sha256(SERVER_URL)).slice(0, 16)}:account_0`;

const makeRepo = (cache: Record<string, string> = {}) => {
  const storage: IStorage = {
    async setItem(key: string, value: string) {
      cache[key] = value;
    },
    async getItem(key: string) {
      return cache[key];
    },
  };
  return { cache, repo: new LayerzAssetSwapRepository(new NamespacedStorage(storage, SERVER_URL, 0)), keyOf: (suffix: string) => `${NAMESPACE}:${suffix}` };
};

const record = (id: string, overrides: Record<string, unknown> = {}): SwapRecord =>
  ({ id, fundingSend: 'unsent', state: 'accepted', createdAt: 1, updatedAt: 1, ...overrides }) as unknown as SwapRecord;
const rfq = (rfqId: string, updatedAt: number, state = 'funded'): RfqSwapRecord => ({ rfqId, updatedAt, state, createdAt: 1 }) as unknown as RfqSwapRecord;
const assetSwap = (id: string): AssetSwap => ({ id, status: 'open', createdAt: 1 }) as unknown as AssetSwap;
const markets = (fetchedAt: number): MarketsCacheEntry => ({ markets: [], fetchedAt });

/** The Boltz rows step 6 needs, in the same namespace. */
const withBoltzRows = (keyOf: (suffix: string) => string, cache: Record<string, string>) => {
  const rows = {
    [keyOf('swaps:reverse')]: JSON.stringify([{ id: 'rev1', type: 'reverse', status: 'invoice.settled' }]),
    [keyOf('swaps:submarine')]: JSON.stringify([{ id: 'sub1', type: 'submarine', status: 'invoice.pending' }]),
    [keyOf('swaps:chain')]: '[]',
  };
  Object.assign(cache, rows);
  return rows;
};

test('swap records page by id with an exclusive cursor, and pages are validated', async () => {
  const { repo } = makeRepo();
  for (const id of ['c', 'a', 'd', 'b']) await repo.saveSwapRecord(record(id));

  const first = await repo.getSwapRecordsPage({ limit: 2 });
  assert.deepEqual(
    first.items.map((r) => r.id),
    ['a', 'b']
  );
  assert.strictEqual(first.nextCursor, 'b');
  const second = await repo.getSwapRecordsPage({ limit: 2, after: first.nextCursor });
  assert.deepEqual(
    second.items.map((r) => r.id),
    ['c', 'd']
  );
  assert.strictEqual(second.nextCursor, undefined);

  await assert.rejects(repo.getSwapRecordsPage({ limit: 0 }), RangeError);
  await assert.rejects(repo.getSwapRecordsPage({ limit: MAX_PAGE_SIZE + 1 }), RangeError);
});

test('asset swaps page by id; a save replaces by id', async () => {
  const { repo } = makeRepo();
  await repo.saveSwap(assetSwap('b'));
  await repo.saveSwap(assetSwap('a'));
  await repo.saveSwap({ ...assetSwap('b'), status: 'filled' } as unknown as AssetSwap);

  const page = await repo.getAssetSwapsPage({ limit: 10 });
  assert.deepEqual(
    page.items.map((s) => s.id),
    ['a', 'b']
  );
  assert.strictEqual((page.items[1] as unknown as { status: string }).status, 'filled');
  assert.deepEqual(
    (await repo.getAssetSwapsPage({ limit: 10, after: 'a' })).items.map((s) => s.id),
    ['b']
  );
});

test('RFQ swaps page by (updatedAt, rfqId), filter by state and since, and reject a bad since', async () => {
  const { repo } = makeRepo();
  await repo.saveRfqSwap(rfq('b', 20));
  await repo.saveRfqSwap(rfq('a', 20));
  await repo.saveRfqSwap(rfq('c', 10, 'refunded'));
  await repo.saveRfqSwap(rfq('d', 30));

  const first = await repo.getRfqSwapsPage({}, { limit: 2 });
  assert.deepEqual(
    first.items.map((r) => r.rfqId),
    ['c', 'a']
  );
  assert.deepEqual(first.nextCursor, { updatedAt: 20, rfqId: 'a' });
  assert.deepEqual(
    (await repo.getRfqSwapsPage({}, { limit: 10, after: first.nextCursor })).items.map((r) => r.rfqId),
    ['b', 'd']
  );
  assert.deepEqual(
    (await repo.getRfqSwapsPage({ state: 'refunded' as RfqSwapRecord['state'] }, { limit: 10 })).items.map((r) => r.rfqId),
    ['c']
  );
  assert.deepEqual(
    (await repo.getRfqSwapsPage({ since: 20 }, { limit: 10 })).items.map((r) => r.rfqId),
    ['a', 'b', 'd']
  );
  await assert.rejects(repo.getRfqSwapsPage({ since: -1 }, { limit: 10 }), RangeError);

  assert.strictEqual((await repo.getRfqSwap('d'))?.updatedAt, 30);
  await repo.removeRfqSwap('d');
  assert.strictEqual(await repo.getRfqSwap('d'), undefined);
});

test('createSwapRecordIfAbsent succeeds exactly once, even when raced', async () => {
  const { repo } = makeRepo();
  const results = await Promise.all([repo.createSwapRecordIfAbsent(record('q1')), repo.createSwapRecordIfAbsent(record('q1', { state: 'other' })), repo.createSwapRecordIfAbsent(record('q1'))]);
  assert.deepEqual(results.filter(Boolean).length, 1);
  assert.strictEqual(results[0], true);
  // the losing callers left the existing record untouched
  assert.strictEqual(((await repo.getSwapRecord('q1')) as unknown as { state: string }).state, 'accepted');
  assert.strictEqual((await repo.getSwapRecordsPage({ limit: 10 })).items.length, 1);
});

test('claimSwapFunding flips an unsent record exactly once, and refuses stamped or missing records', async () => {
  const { repo } = makeRepo();
  await repo.saveSwapRecord(record('q1'));
  await repo.saveSwapRecord(record('stamped', { fundingTxid: 'f'.repeat(64) }));

  const results = await Promise.all([repo.claimSwapFunding('q1'), repo.claimSwapFunding('q1'), repo.claimSwapFunding('q1')]);
  assert.deepEqual(results, [true, false, false]);
  assert.strictEqual(((await repo.getSwapRecord('q1')) as unknown as { fundingSend: string }).fundingSend, 'claimed');

  assert.strictEqual(await repo.claimSwapFunding('stamped'), false);
  assert.strictEqual(await repo.claimSwapFunding('missing'), false);
});

test('concurrent saves across collections do not drop each other', async () => {
  const { repo } = makeRepo();
  await Promise.all([
    ...['a', 'b', 'c', 'd'].map((id) => repo.saveSwapRecord(record(id))),
    ...['a', 'b'].map((id) => repo.saveSwap(assetSwap(id))),
    repo.saveRfqSwap(rfq('r1', 1)),
    repo.markTxidsScanned(['t1']),
    repo.markTxidsScanned(['t2', 't1']),
    repo.saveCachedMarkets('bitcoin', 'local', markets(1)),
    repo.saveCachedMarkets('mutinynet', 'https://registry', markets(2)),
  ]);
  assert.deepEqual(
    (await repo.getSwapRecordsPage({ limit: 10 })).items.map((r) => r.id),
    ['a', 'b', 'c', 'd']
  );
  assert.strictEqual((await repo.getAssetSwapsPage({ limit: 10 })).items.length, 2);
  assert.ok(await repo.getRfqSwap('r1'));
  assert.deepEqual([...(await repo.getScannedTxids())].sort(), ['t1', 't2']);
  assert.strictEqual((await repo.getCachedMarkets('bitcoin', 'local'))?.fetchedAt, 1);
  assert.strictEqual((await repo.getCachedMarkets('mutinynet', 'https://registry'))?.fetchedAt, 2);
  assert.strictEqual(await repo.getCachedMarkets('bitcoin', 'https://registry'), undefined);
});

test('markets live under their own key, apart from the records', async () => {
  const { repo, cache, keyOf } = makeRepo();
  await repo.saveSwapRecord(record('q1'));
  const recordsBefore = cache[keyOf(SWAP_STORAGE_KEYS.records)];
  await repo.saveCachedMarkets('bitcoin', 'local', markets(5));

  assert.strictEqual(cache[keyOf(SWAP_STORAGE_KEYS.records)], recordsBefore);
  assert.deepEqual(JSON.parse(cache[keyOf(SWAP_STORAGE_KEYS.markets)]), { 'bitcoin|local': markets(5) });
  assert.ok(!cache[keyOf(SWAP_STORAGE_KEYS.records)].includes('fetchedAt'));
});

test('an unreadable collection throws and is never overwritten', async () => {
  const { repo, cache, keyOf } = makeRepo();
  await repo.saveSwapRecord(record('funded', { fundingTxid: 'f'.repeat(64) }));
  const corrupt = cache[keyOf(SWAP_STORAGE_KEYS.records)].slice(0, -3); // truncated write
  cache[keyOf(SWAP_STORAGE_KEYS.records)] = corrupt;

  await assert.rejects(repo.getSwapRecord('funded'), ArkStorageReadError);
  await assert.rejects(repo.getSwapRecordsPage({ limit: 10 }), ArkStorageReadError);
  await assert.rejects(repo.saveSwapRecord(record('new')), ArkStorageReadError);
  await assert.rejects(repo.createSwapRecordIfAbsent(record('new')), ArkStorageReadError);
  await assert.rejects(repo.claimSwapFunding('funded'), ArkStorageReadError);
  await assert.rejects(repo.removeSwapRecord('funded'), ArkStorageReadError);
  assert.strictEqual(cache[keyOf(SWAP_STORAGE_KEYS.records)], corrupt);

  // valid JSON of the wrong shape is unreadable too
  cache[keyOf(SWAP_STORAGE_KEYS.rfq)] = '{"rfqId":"x"}';
  await assert.rejects(repo.saveRfqSwap(rfq('r', 1)), ArkStorageReadError);
  assert.strictEqual(cache[keyOf(SWAP_STORAGE_KEYS.rfq)], '{"rfqId":"x"}');

  // the queue is not wedged by a failed mutation
  await repo.saveSwap(assetSwap('ok'));
  assert.strictEqual((await repo.getAssetSwapsPage({ limit: 10 })).items.length, 1);
});

test('a malformed row is skipped, the rest are served', async () => {
  const { repo, cache, keyOf } = makeRepo();
  cache[keyOf(SWAP_STORAGE_KEYS.records)] = JSON.stringify([record('a'), { noId: true }, 'junk', null, record('b')]);
  assert.deepEqual(
    (await repo.getSwapRecordsPage({ limit: 10 })).items.map((r) => r.id),
    ['a', 'b']
  );
  cache[keyOf(SWAP_STORAGE_KEYS.markets)] = JSON.stringify({ 'bitcoin|good': markets(1), 'bitcoin|bad': { markets: 'x' } });
  assert.strictEqual((await repo.getCachedMarkets('bitcoin', 'good'))?.fetchedAt, 1);
  assert.strictEqual(await repo.getCachedMarkets('bitcoin', 'bad'), undefined);
});

test('the Boltz swaps:* rows stay byte-identical through every method and clear()', async () => {
  const { repo, cache, keyOf } = makeRepo();
  const boltzRows = withBoltzRows(keyOf, cache);

  await repo.saveSwap(assetSwap('a'));
  await repo.getAssetSwapsPage({ limit: 10 });
  await repo.saveRfqSwap(rfq('r', 1));
  await repo.getRfqSwap('r');
  await repo.getRfqSwapsPage({}, { limit: 10 });
  await repo.removeRfqSwap('r');
  await repo.saveSwapRecord(record('q'));
  await repo.createSwapRecordIfAbsent(record('q2'));
  await repo.claimSwapFunding('q2');
  await repo.getSwapRecord('q');
  await repo.getSwapRecordsPage({ limit: 10 });
  await repo.removeSwapRecord('q');
  await repo.markTxidsScanned(['t']);
  await repo.getScannedTxids();
  await repo.saveCachedMarkets('bitcoin', 'local', markets(1));
  await repo.getCachedMarkets('bitcoin', 'local');
  await repo.clear();

  for (const [key, value] of Object.entries(boltzRows)) assert.strictEqual(cache[key], value, key);
  assert.ok(Object.values(SWAP_STORAGE_KEYS).every((suffix) => !suffix.startsWith('swaps:')));
});

test('clear() empties every collection', async () => {
  const { repo } = makeRepo();
  await repo.saveSwapRecord(record('q'));
  await repo.saveSwap(assetSwap('a'));
  await repo.saveRfqSwap(rfq('r', 1));
  await repo.markTxidsScanned(['t']);
  await repo.saveCachedMarkets('bitcoin', 'local', markets(1));
  await repo.clear();

  assert.strictEqual((await repo.getSwapRecordsPage({ limit: 10 })).items.length, 0);
  assert.strictEqual((await repo.getAssetSwapsPage({ limit: 10 })).items.length, 0);
  assert.strictEqual((await repo.getRfqSwapsPage({}, { limit: 10 })).items.length, 0);
  assert.strictEqual((await repo.getScannedTxids()).size, 0);
  assert.strictEqual(await repo.getCachedMarkets('bitcoin', 'local'), undefined);
});

test('answers the same as the SDK in-memory repository for the same operations', async () => {
  const ours: AssetSwapRepository = makeRepo().repo;
  const reference: AssetSwapRepository = new InMemoryAssetSwapRepository();

  const run = async (repo: AssetSwapRepository) => {
    const out: unknown[] = [];
    for (const id of ['m', 'c', 'x', 'a']) await repo.saveSwapRecord(record(id));
    out.push(await repo.createSwapRecordIfAbsent(record('c')), await repo.createSwapRecordIfAbsent(record('b')));
    out.push(await repo.claimSwapFunding('b'), await repo.claimSwapFunding('b'), await repo.claimSwapFunding('nope'));
    await repo.removeSwapRecord('x');
    out.push(await repo.getSwapRecordsPage({ limit: 2 }), await repo.getSwapRecordsPage({ limit: 2, after: 'b' }), await repo.getSwapRecord('b'));
    for (const [id, at] of [
      ['r2', 5],
      ['r1', 5],
      ['r3', 1],
    ] as const)
      await repo.saveRfqSwap(rfq(id, at));
    out.push(await repo.getRfqSwapsPage({}, { limit: 2 }), await repo.getRfqSwapsPage({ since: 5 }, { limit: 10, after: { updatedAt: 5, rfqId: 'r1' } }));
    for (const id of ['s2', 's1']) await repo.saveSwap(assetSwap(id));
    out.push(await repo.getAssetSwapsPage({ limit: 1 }));
    await repo.markTxidsScanned(['b', 'a', 'b']);
    out.push([...(await repo.getScannedTxids())].sort());
    await repo.saveCachedMarkets('bitcoin', 'r', markets(7));
    out.push(await repo.getCachedMarkets('bitcoin', 'r'), await repo.getCachedMarkets('bitcoin', 'other'));
    return out;
  };

  assert.deepStrictEqual(JSON.parse(JSON.stringify(await run(ours))), JSON.parse(JSON.stringify(await run(reference))));
});
