import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  assertPageRequest,
  pageResult,
  type ArkTransaction,
  type AtomicWalletState,
  type Contract,
  type ContractFilter,
  type ContractRepository,
  type ExtendedCoin,
  type ExtendedVirtualCoin,
  type Outpoint,
  type PageRequest,
  type PageResult,
  type ScriptVtxoCursor,
  type ScriptVtxoPageOptions,
  type StoredVtxo,
  type TransactionHistoryPageCursor,
  type TransactionHistoryPageFilter,
  type WalletRepository,
} from '@arkade-os/sdk';
import { type AssetSwap, type AssetSwapRepository, type MarketsCacheEntry, type RfqSwapPageCursor, type RfqSwapPageFilter, type SwapRecord } from '@arkade-os/swap';

import { IStorage } from '../../types/IStorage';
import { parseStoredTransactionList, parseStoredUtxoList, parseStoredVtxoList, stringifyTransactionList, stringifyUtxoList, stringifyVtxoList } from './ark-wallet-storage';

const ARK_STORAGE_PREFIX = 'ark-sdk-v2';

type WalletState = NonNullable<Awaited<ReturnType<WalletRepository['getWalletState']>>>;
type RfqSwapRecord = NonNullable<Awaited<ReturnType<AssetSwapRepository['getRfqSwap']>>>;

type SwapBlob = {
  swaps: AssetSwap[];
  rfq: RfqSwapRecord[];
  records: SwapRecord[];
  scanned: string[];
  markets: Record<string, MarketsCacheEntry>;
};

const EMPTY_SWAP_BLOB = (): SwapBlob => ({ swaps: [], rfq: [], records: [], scanned: [], markets: {} });

/**
 * One Ark account on one operator, stored in the app's key-value storage.
 *
 * The prefix stays `ark-sdk-v2` on purpose: SDK 0.5 did not get a new database.
 * Existing virtual outputs, history, and HTLC contract rows are read in place.
 * Writes are serialized because every repository here is a read-modify-write of one JSON value.
 */
export class NamespacedStorage {
  private readonly namespace: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: IStorage,
    serverUrl: string,
    accountNumber: number
  ) {
    const networkId = bytesToHex(sha256(serverUrl)).slice(0, 16);
    this.namespace = `${ARK_STORAGE_PREFIX}:${networkId}:account_${accountNumber}`;
  }

  private key(suffix: string) {
    return `${this.namespace}:${suffix}`;
  }

  /** Run `operation` after every earlier read-modify-write on this namespace. */
  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async readJson<T>(suffix: string, fallback: T): Promise<T> {
    const raw = await this.storage.getItem(this.key(suffix));
    if (!raw) return fallback;

    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null) return fallback;
      return parsed as T;
    } catch (error) {
      console.error('ARK storage: failed to read', this.key(suffix), error);
      return fallback;
    }
  }

  async writeJson(suffix: string, value: unknown): Promise<void> {
    await this.storage.setItem(this.key(suffix), JSON.stringify(value));
  }

  async readVtxos(address: string): Promise<ExtendedVirtualCoin[]> {
    const raw = await this.storage.getItem(this.key(`wallet:vtxos:${address}`));
    if (!raw) return [];
    try {
      return parseStoredVtxoList(raw);
    } catch (error) {
      console.error('ARK storage: failed to read vtxos', address, error);
      return [];
    }
  }

  async writeVtxos(address: string, vtxos: ExtendedVirtualCoin[]): Promise<void> {
    await this.storage.setItem(this.key(`wallet:vtxos:${address}`), stringifyVtxoList(vtxos));
  }

  async readUtxos(address: string): Promise<ExtendedCoin[]> {
    const raw = await this.storage.getItem(this.key(`wallet:utxos:${address}`));
    if (!raw) return [];
    try {
      return parseStoredUtxoList(raw);
    } catch (error) {
      console.error('ARK storage: failed to read utxos', address, error);
      return [];
    }
  }

  async writeUtxos(address: string, utxos: ExtendedCoin[]): Promise<void> {
    await this.storage.setItem(this.key(`wallet:utxos:${address}`), stringifyUtxoList(utxos));
  }

  async readTransactions(address: string): Promise<ArkTransaction[]> {
    const raw = await this.storage.getItem(this.key(`wallet:txs:${address}`));
    if (!raw) return [];
    try {
      return parseStoredTransactionList(raw);
    } catch (error) {
      console.error('ARK storage: failed to read txs', address, error);
      return [];
    }
  }

  async writeTransactions(address: string, txs: ArkTransaction[]): Promise<void> {
    await this.storage.setItem(this.key(`wallet:txs:${address}`), stringifyTransactionList(txs));
  }
}

const mergeByKey = <T>(existing: T[], incoming: T[], toKey: (value: T) => string): T[] => {
  const next = new Map<string, T>();
  existing.forEach((value) => next.set(toKey(value), value));
  incoming.forEach((value) => next.set(toKey(value), value));
  return [...next.values()];
};

const compareOutpoints = (a: Outpoint, b: Outpoint): number => (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout);

const compareTxKeys = (a: ArkTransaction['key'], b: ArkTransaction['key']): number => {
  for (const field of ['boardingTxid', 'commitmentTxid', 'arkTxid'] as const) {
    if (a[field] < b[field]) return -1;
    if (a[field] > b[field]) return 1;
  }
  return 0;
};

const historyCursor = (tx: ArkTransaction): TransactionHistoryPageCursor => ({ createdAt: tx.createdAt, key: tx.key });

const compareHistory = (a: TransactionHistoryPageCursor, b: TransactionHistoryPageCursor): number => a.createdAt - b.createdAt || compareTxKeys(a.key, b.key);

const scriptCursor = (row: StoredVtxo): ScriptVtxoCursor => ({ address: row.address, txid: row.vtxo.txid, vout: row.vtxo.vout });

const compareScriptCursors = (a: ScriptVtxoCursor, b: ScriptVtxoCursor): number => (a.address < b.address ? -1 : a.address > b.address ? 1 : compareOutpoints(a, b));

const txKey = (tx: ArkTransaction): string => `${tx.key.boardingTxid}:${tx.key.commitmentTxid}:${tx.key.arkTxid}`;

/**
 * SDK 0.5 wallet repository over the existing per-address JSON blobs.
 * `version` is 2 because reads are paged. The bytes on disk are the 0.4 blobs.
 */
export class LayerzWalletRepository implements WalletRepository {
  readonly version = 2 as const;
  readonly atomicWalletState: AtomicWalletState;

  constructor(private readonly storage: NamespacedStorage) {
    this.atomicWalletState = {
      version: 1,
      persistent: true,
      update: (updater) =>
        this.storage.exclusive(async () => {
          const current = (await this.storage.readJson<WalletState | null>('wallet:state', null)) ?? {};
          const next = updater(typeof structuredClone === 'function' ? structuredClone(current) : { ...current });
          if (next && typeof (next as { then?: unknown }).then === 'function') {
            throw new TypeError('wallet-state updater must be synchronous');
          }
          await this.storage.writeJson('wallet:state', next);
        }),
    };
  }

  async clear(): Promise<void> {
    await this.storage.exclusive(async () => {
      const addresses = await this.addresses();
      await Promise.all(addresses.flatMap((address) => [this.storage.writeVtxos(address, []), this.storage.writeUtxos(address, []), this.storage.writeTransactions(address, [])]));
      await this.storage.writeJson('wallet:addresses', []);
      await this.storage.writeJson('wallet:state', null);
    });
  }

  async getVtxosPage(address: string, page: PageRequest<Outpoint>): Promise<PageResult<ExtendedVirtualCoin, Outpoint>> {
    return pageOutpoints(await this.storage.readVtxos(address), page);
  }

  async saveVtxos(address: string, vtxos: ExtendedVirtualCoin[]): Promise<void> {
    await this.storage.exclusive(async () => {
      const existing = await this.storage.readVtxos(address);
      await this.trackAddress(address);
      await this.storage.writeVtxos(
        address,
        mergeByKey(existing, vtxos, (item) => `${item.txid}:${item.vout}`)
      );
    });
  }

  async deleteVtxos(address: string): Promise<void> {
    await this.storage.writeVtxos(address, []);
  }

  async getVtxosForScriptPage(script: string, page: PageRequest<ScriptVtxoCursor>, options?: ScriptVtxoPageOptions): Promise<PageResult<StoredVtxo, ScriptVtxoCursor>> {
    assertPageRequest(page);
    const rows: StoredVtxo[] = [];
    for (const address of await this.addresses()) {
      for (const vtxo of await this.storage.readVtxos(address)) {
        if (!vtxo.script || vtxo.script !== script) continue;
        if (options?.unspentOnly && vtxo.isSpent === true) continue;
        rows.push({ address, vtxo });
      }
    }
    const selected = rows
      .filter((row) => page.after === undefined || compareScriptCursors(scriptCursor(row), page.after) > 0)
      .sort((a, b) => compareScriptCursors(scriptCursor(a), scriptCursor(b)))
      .slice(0, page.limit + 1);
    return pageResult(selected, page.limit, scriptCursor);
  }

  async saveVtxosForScript(key: { script: string; address?: string }, vtxos: ExtendedVirtualCoin[]): Promise<void> {
    if (!key.address) throw new Error('LayerzWalletRepository: saveVtxosForScript requires an address');
    const mismatches = vtxos.filter((vtxo) => vtxo.script !== key.script);
    if (mismatches.length > 0) {
      throw new Error(`LayerzWalletRepository: refusing to persist ${mismatches.length} virtual output(s) whose script does not match ${key.script}`);
    }
    await this.saveVtxos(key.address, vtxos);
  }

  async deleteVtxosForScript(script: string): Promise<void> {
    await this.storage.exclusive(async () => {
      for (const address of await this.addresses()) {
        const kept = (await this.storage.readVtxos(address)).filter((vtxo) => vtxo.script !== script);
        await this.storage.writeVtxos(address, kept);
      }
    });
  }

  async getUtxosPage(address: string, page: PageRequest<Outpoint>): Promise<PageResult<ExtendedCoin, Outpoint>> {
    return pageOutpoints(await this.storage.readUtxos(address), page);
  }

  async saveUtxos(addressOrBatch: string | ReadonlyMap<string, ExtendedCoin[]>, utxos: ExtendedCoin[] = []): Promise<void> {
    const entries = typeof addressOrBatch === 'string' ? [[addressOrBatch, utxos] as const] : [...addressOrBatch];
    await this.storage.exclusive(async () => {
      for (const [address, list] of entries) {
        const existing = await this.storage.readUtxos(address);
        await this.trackAddress(address);
        await this.storage.writeUtxos(
          address,
          mergeByKey(existing, list, (item) => `${item.txid}:${item.vout}`)
        );
      }
    });
  }

  async deleteUtxos(address: string): Promise<void> {
    await this.storage.writeUtxos(address, []);
  }

  async getTransactionHistoryPage(filter: TransactionHistoryPageFilter, page: PageRequest<TransactionHistoryPageCursor>): Promise<PageResult<ArkTransaction, TransactionHistoryPageCursor>> {
    assertPageRequest(page);
    if (filter.since !== undefined && (!Number.isSafeInteger(filter.since) || filter.since < 0)) {
      throw new RangeError('history since must be non-negative Unix milliseconds');
    }
    const rows = (await this.storage.readTransactions(filter.address))
      .filter((tx) => (filter.since === undefined || tx.createdAt >= filter.since) && (page.after === undefined || compareHistory(historyCursor(tx), page.after) > 0))
      .sort((a, b) => compareHistory(historyCursor(a), historyCursor(b)))
      .slice(0, page.limit + 1);
    return pageResult(rows, page.limit, historyCursor);
  }

  async saveTransactions(address: string, txs: ArkTransaction[]): Promise<void> {
    await this.storage.exclusive(async () => {
      const existing = await this.storage.readTransactions(address);
      await this.trackAddress(address);
      await this.storage.writeTransactions(address, mergeByKey(existing, txs, txKey));
    });
  }

  async deleteTransactions(address: string): Promise<void> {
    await this.storage.writeTransactions(address, []);
  }

  async getWalletState(): Promise<WalletState | null> {
    return this.storage.readJson<WalletState | null>('wallet:state', null);
  }

  async saveWalletState(state: WalletState): Promise<void> {
    await this.storage.exclusive(async () => {
      await this.storage.writeJson('wallet:state', state);
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    // The app owns the underlying storage.
  }

  private async addresses(): Promise<string[]> {
    return this.storage.readJson<string[]>('wallet:addresses', []);
  }

  private async trackAddress(address: string): Promise<void> {
    const addresses = await this.addresses();
    if (addresses.includes(address)) return;
    await this.storage.writeJson('wallet:addresses', [...addresses, address]);
  }
}

function pageOutpoints<Item extends Outpoint>(rows: Item[], page: PageRequest<Outpoint>): PageResult<Item, Outpoint> {
  assertPageRequest(page);
  const selected = rows
    .filter((row) => page.after === undefined || compareOutpoints(row, page.after) > 0)
    .sort(compareOutpoints)
    .slice(0, page.limit + 1);
  return pageResult(selected, page.limit, ({ txid, vout }) => ({ txid, vout }));
}

type ContractScope = 'offchain' | 'onchain' | 'both';
type ContractWatch = 'watched' | 'awaiting-funds' | 'retained';

/** Rows written before `watch` existed are watched. Boarding is the only built-in type whose default scope is onchain. */
function watchOf(contract: Contract): ContractWatch {
  return contract.watch ?? 'watched';
}

function scopeOf(contract: Contract): ContractScope {
  if (contract.scope) return contract.scope;
  return contract.type === 'boarding' ? 'onchain' : 'offchain';
}

function matches<T>(value: T, criterion?: T | T[]): boolean {
  if (criterion === undefined) return true;
  return Array.isArray(criterion) ? criterion.includes(value) : value === criterion;
}

function filterMatchesNothing(filter?: ContractFilter): boolean {
  return [filter?.script, filter?.state, filter?.type, filter?.watch, filter?.scope].some((value) => Array.isArray(value) && value.length === 0);
}

/**
 * SDK 0.5 contract repository. `version` is 4 (paged reads, `watch`, `scope`).
 * A missing `watch` still means `watched`, so a 0.4 HTLC row stays visible and can be swept.
 */
export class LayerzContractRepository implements ContractRepository {
  readonly version = 4 as const;

  constructor(private readonly storage: NamespacedStorage) {}

  async clear(): Promise<void> {
    await this.storage.exclusive(async () => {
      await this.storage.writeJson('contracts', []);
    });
  }

  async getContractsPage(filter: ContractFilter | undefined, page: PageRequest): Promise<PageResult<Contract>> {
    assertPageRequest(page);
    if (filterMatchesNothing(filter)) return { items: [] };
    const rows = (await this.readContracts())
      .filter((contract) => page.after === undefined || contract.script > page.after)
      .filter(
        (contract) =>
          !filter ||
          (matches(contract.script, filter.script) &&
            matches(contract.state, filter.state) &&
            matches(contract.type, filter.type) &&
            matches(watchOf(contract), filter.watch) &&
            matches(scopeOf(contract), filter.scope))
      )
      .sort((a, b) => (a.script < b.script ? -1 : a.script > b.script ? 1 : 0))
      .slice(0, page.limit + 1);
    return pageResult(rows, page.limit, (contract) => contract.script);
  }

  async saveContract(contract: Contract): Promise<void> {
    await this.storage.exclusive(async () => {
      const contracts = (await this.readContracts()).filter((existing) => existing.script !== contract.script);
      contracts.push(contract);
      await this.writeContracts(contracts);
    });
  }

  async deleteContract(script: string): Promise<void> {
    await this.storage.exclusive(async () => {
      await this.writeContracts((await this.readContracts()).filter((contract) => contract.script !== script));
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    // The app owns the underlying storage.
  }

  private async readContracts(): Promise<Contract[]> {
    const parsed = await this.storage.readJson<Contract[]>('contracts', []);
    return parsed.filter((contract): contract is Contract => {
      if (!contract || typeof contract !== 'object') return false;
      if (typeof contract.script !== 'string' || typeof contract.address !== 'string' || typeof contract.type !== 'string') return false;
      if (typeof contract.createdAt !== 'number') return false;
      if (contract.state !== 'active' && contract.state !== 'inactive') contract.state = 'active';
      return true;
    });
  }

  private async writeContracts(contracts: Contract[]): Promise<void> {
    await this.storage.writeJson('contracts', contracts);
  }
}

const marketsKey = (network: string, registry: string) => `arkade-intents-markets-${network}-${registry}`;

function claimedFunding(record: SwapRecord): SwapRecord | undefined {
  if (record.fundingSend === 'unsent' && record.fundingTxid === undefined && record.fundingNotSubmitted === undefined) {
    return { ...record, fundingSend: 'claimed' };
  }
  return undefined;
}

/**
 * `@arkade-os/swap` repository, version 6, in the same key-value storage as the wallet.
 * Boltz swap rows are a different protocol and are not copied here. Their coins are swept
 * from the HTLC contracts, not replayed as Intents.
 */
export class LayerzAssetSwapRepository implements AssetSwapRepository {
  readonly version = 6 as const;

  constructor(private readonly storage: NamespacedStorage) {}

  async saveSwap(swap: AssetSwap): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      const index = blob.swaps.findIndex((existing) => existing.id === swap.id);
      if (index === -1) blob.swaps.push(swap);
      else blob.swaps[index] = swap;
      await this.write(blob);
    });
  }

  async getAssetSwapsPage(page: PageRequest): Promise<PageResult<AssetSwap>> {
    return pageById(await this.read().then((blob) => blob.swaps), page, (swap) => swap.id);
  }

  async saveRfqSwap(record: RfqSwapRecord): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      const index = blob.rfq.findIndex((existing) => existing.rfqId === record.rfqId);
      if (index === -1) blob.rfq.push(record);
      else blob.rfq[index] = record;
      await this.write(blob);
    });
  }

  async getRfqSwap(rfqId: string): Promise<RfqSwapRecord | undefined> {
    return (await this.read()).rfq.find((record) => record.rfqId === rfqId);
  }

  async getRfqSwapsPage(filter: RfqSwapPageFilter, page: PageRequest<RfqSwapPageCursor>): Promise<PageResult<RfqSwapRecord, RfqSwapPageCursor>> {
    assertPageRequest(page);
    if (filter.since !== undefined && (!Number.isSafeInteger(filter.since) || filter.since < 0)) {
      throw new RangeError('RFQ history since must be non-negative Unix seconds');
    }
    const rows = (await this.read()).rfq
      .filter((record) => (filter.state === undefined || record.state === filter.state) && (filter.since === undefined || record.updatedAt >= filter.since))
      .filter((record) => !page.after || record.updatedAt > page.after.updatedAt || (record.updatedAt === page.after.updatedAt && record.rfqId > page.after.rfqId))
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.rfqId < b.rfqId ? -1 : a.rfqId > b.rfqId ? 1 : 0))
      .slice(0, page.limit + 1);
    return pageResult(rows, page.limit, (record) => ({ updatedAt: record.updatedAt, rfqId: record.rfqId }));
  }

  async removeRfqSwap(rfqId: string): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      blob.rfq = blob.rfq.filter((record) => record.rfqId !== rfqId);
      await this.write(blob);
    });
  }

  async saveSwapRecord(record: SwapRecord): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      const index = blob.records.findIndex((existing) => existing.id === record.id);
      if (index === -1) blob.records.push(record);
      else blob.records[index] = record;
      await this.write(blob);
    });
  }

  async createSwapRecordIfAbsent(record: SwapRecord): Promise<boolean> {
    return this.storage.exclusive(async () => {
      const blob = await this.read();
      if (blob.records.some((existing) => existing.id === record.id)) return false;
      blob.records.push(record);
      await this.write(blob);
      return true;
    });
  }

  async claimSwapFunding(id: string): Promise<boolean> {
    return this.storage.exclusive(async () => {
      const blob = await this.read();
      const index = blob.records.findIndex((record) => record.id === id);
      if (index === -1) return false;
      const claimed = claimedFunding(blob.records[index]);
      if (!claimed) return false;
      blob.records[index] = claimed;
      await this.write(blob);
      return true;
    });
  }

  async getSwapRecord(id: string): Promise<SwapRecord | undefined> {
    return (await this.read()).records.find((record) => record.id === id);
  }

  async getSwapRecordsPage(page: PageRequest): Promise<PageResult<SwapRecord>> {
    return pageById(await this.read().then((blob) => blob.records), page, (record) => record.id);
  }

  async removeSwapRecord(id: string): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      blob.records = blob.records.filter((record) => record.id !== id);
      await this.write(blob);
    });
  }

  async getScannedTxids(): Promise<Set<string>> {
    return new Set((await this.read()).scanned);
  }

  async markTxidsScanned(txids: Iterable<string>): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      const scanned = new Set(blob.scanned);
      for (const txid of txids) scanned.add(txid);
      blob.scanned = [...scanned];
      await this.write(blob);
    });
  }

  async getCachedMarkets(network: string, registry: string): Promise<MarketsCacheEntry | undefined> {
    return (await this.read()).markets[marketsKey(network, registry)];
  }

  async saveCachedMarkets(network: string, registry: string, entry: MarketsCacheEntry): Promise<void> {
    await this.storage.exclusive(async () => {
      const blob = await this.read();
      blob.markets[marketsKey(network, registry)] = entry;
      await this.write(blob);
    });
  }

  async clear(): Promise<void> {
    await this.storage.exclusive(async () => {
      await this.write(EMPTY_SWAP_BLOB());
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    // Disposing the client must not delete swap records.
  }

  private async read(): Promise<SwapBlob> {
    const parsed = await this.storage.readJson<Partial<SwapBlob>>('intents:v6', EMPTY_SWAP_BLOB());
    return {
      swaps: Array.isArray(parsed.swaps) ? parsed.swaps : [],
      rfq: Array.isArray(parsed.rfq) ? parsed.rfq : [],
      records: Array.isArray(parsed.records) ? parsed.records : [],
      scanned: Array.isArray(parsed.scanned) ? parsed.scanned.filter((txid) => typeof txid === 'string') : [],
      markets: parsed.markets && typeof parsed.markets === 'object' ? parsed.markets : {},
    };
  }

  private async write(blob: SwapBlob): Promise<void> {
    await this.storage.writeJson('intents:v6', blob);
  }
}

function pageById<Item>(items: Item[], page: PageRequest, idOf: (item: Item) => string): PageResult<Item> {
  assertPageRequest(page);
  const rows = items
    .filter((item) => page.after === undefined || idOf(item) > page.after)
    .sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0))
    .slice(0, page.limit + 1);
  return pageResult(rows, page.limit, idOf);
}
