import { ArkAddress, Ramps, SingleKey, TxType, VtxoManager, Wallet, type WalletBalance } from '@arkade-os/sdk';
import { ExpoArkProvider, ExpoIndexerProvider } from '@arkade-os/sdk/adapters/expo';
import { btcOn, createSwapClient, type Swap, type SwapClient } from '@arkade-os/swap';
import ecc from '@bitcoinerlab/secp256k1';
import assert from 'assert';
import BIP32Factory from 'bip32';
import * as bip39 from 'bip39';
import bolt11 from 'bolt11';

import { IStorage } from '@shared/types/IStorage';
import { CommonSwap } from '@shared/types/common-swap';
import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import { sleep } from '../../modules/sleep';
import { CommonTokenTransfer, CommonTransaction } from '../../types/common-transaction';
import { NETWORK_ARK, NETWORK_ARK_MUTINYNET } from '../../types/networks';
import { CachedTokenInfo } from '../../types/token-info';
import { AbstractHDElectrumWallet } from './abstract-hd-electrum-wallet';
import { createLightningInvoiceResponse, InterfaceLightningWallet, LightningPaymentLimitsResponse } from './interface-lightning-wallet';
import { InterfaceAccountBasedWallet } from './interface-account-based-wallet';
import { InterfaceCanHaveTokens } from './interface-can-have-tokens';
import { LayerzAssetSwapRepository, LayerzContractRepository, LayerzWalletRepository, NamespacedStorage } from './ark-repositories';
import { attachLegacyBoltzPreimages, sweepStuckHtlcs } from './ark-htlc-sweep';
import { ARK_LIGHTNING_MAX_SATS, ARK_LIGHTNING_MIN_SATS, ARK_LIGHTNING_SOLVER_CARD } from './ark-lightning';

const bip32 = BIP32Factory(ecc);

/** Written only after restore() succeeds. A failed upgrade retries on the next boot. */
const SDK05_MIGRATION_FLAG = 'migration:sdk05';
const HTLC_SWEEP_COOLDOWN_MS = 30_000;

export class ArkWallet extends AbstractHDElectrumWallet implements InterfaceLightningWallet, InterfaceAccountBasedWallet, InterfaceCanHaveTokens {
  private _wallet: Wallet | undefined = undefined;
  private _lightning: SwapClient | undefined = undefined;
  private _lightningLimits?: LightningPaymentLimitsResponse;
  private _arkServerUrl: string = 'https://mutinynet.arkade.sh';
  protected _accountNumber: number = 0;
  private _manager: VtxoManager | undefined = undefined;
  private _arkStorage: IStorage | undefined = undefined;
  private _arkTokenBalances: CachedTokenInfo[] = [];
  _lastTokensFetch: number = 0;
  private _lastHtlcSweep = 0;
  private _namespace?: NamespacedStorage;
  /** In-flight HTLC sweep. dispose() waits for it so it cannot settle a wallet it is tearing down. */
  private _sweeping?: Promise<void>;
  private _disposePromise?: Promise<void>;

  /** In-flight SDK wallets, so a new init waits out the previous settle poll. */
  private static _inflightDisposes = new Set<Promise<void>>();

  setAccountNumber(value: number) {
    this._accountNumber = value;
  }

  setArkServerUrl(url: string) {
    assert(!this._wallet, 'Wallet already initialized');
    this._arkServerUrl = url;
  }

  /** Stop the settle poll and the swap client. Safe before init and safe to call twice. */
  dispose(): Promise<void> {
    if (this._disposePromise) return this._disposePromise;
    if (!this._wallet && !this._lightning && !this._sweeping) return Promise.resolve();

    const job = this._disposeAfterSweep();
    this._disposePromise = job;
    ArkWallet._inflightDisposes.add(job);
    void job.finally(() => {
      this._disposePromise = undefined;
      ArkWallet._inflightDisposes.delete(job);
    });
    return job;
  }

  private static async waitForDisposes(): Promise<void> {
    while (ArkWallet._inflightDisposes.size > 0) {
      await Promise.allSettled([...ArkWallet._inflightDisposes]);
    }
  }

  private async _disposeAfterSweep(): Promise<void> {
    const sweeping = this._sweeping;
    if (sweeping) await sweeping;
    await this._disposeBody();
  }

  private async _disposeBody(): Promise<void> {
    const wallet = this._wallet;
    const lightning = this._lightning;
    this._wallet = undefined;
    this._manager = undefined;
    this._lightning = undefined;
    this._lightningLimits = undefined;
    this._namespace = undefined;
    try {
      await lightning?.[Symbol.asyncDispose]();
      await wallet?.dispose();
    } catch (error) {
      globalThis.handleError?.(error, 'ark-wallet.ts');
      console.log('ARK dispose error:', error);
    }
  }

  _getIdentity() {
    assert(this.secret, 'No secret provided');
    const mnemonic = this.secret;
    const passphrase = this.passphrase;
    const seed = bip39.mnemonicToSeedSync(mnemonic, passphrase);

    const index = 0;
    const internal = 0;
    const accountNumber = this._accountNumber;
    const root = bip32.fromSeed(seed);
    const path = `m/86'/0'/${accountNumber}'/${internal}/${index}`;
    const child = root.derivePath(path);
    assert(child.privateKey, 'Internal error: no private key for child');

    return SingleKey.fromPrivateKey(child.privateKey);
  }

  async init(layerzStorage: IStorage) {
    await this.dispose();
    await ArkWallet.waitForDisposes();
    this._arkStorage = layerzStorage;

    const identity = this._getIdentity();
    const storage = new NamespacedStorage(layerzStorage, this._arkServerUrl, this._accountNumber);
    this._namespace = storage;
    const walletRepository = new LayerzWalletRepository(storage);
    const contractRepository = new LayerzContractRepository(storage);

    const wallet = await Wallet.create({
      identity,
      storage: {
        walletRepository,
        contractRepository,
      },
      arkProvider: new ExpoArkProvider(this._arkServerUrl),
      indexerProvider: new ExpoIndexerProvider(this._arkServerUrl),
      // The settle poll renews expiring outputs and migrates a deprecated signer while this process is alive.
      settlementConfig: {
        vtxoThreshold: 3 * 24 * 60 * 60,
        deprecatedSignerMigration: true,
      },
    });
    this._wallet = wallet;
    this._manager = await wallet.getVtxoManager();

    await this._migrateToSdk05(storage);
    await this._startLightning(storage);
  }

  /**
   * One restore per namespace after the 0.5 upgrade, then an explicit sweep of any HTLC
   * still holding coins. The flag is written only after restore() succeeds. Cached rows
   * stay: the codecs skip a bad row, and restore rewrites the rest. Renewal after this
   * boot is the settle poll, not a second pass on every balance read.
   */
  private async _migrateToSdk05(storage: NamespacedStorage): Promise<void> {
    assert(this._wallet, 'Ark wallet not initialized');
    assert(this._manager, 'VtxoManager not initialized');

    try {
      if (!(await storage.readJson<boolean>(SDK05_MIGRATION_FLAG, false))) {
        await this._wallet.restore();
        await storage.writeJson(SDK05_MIGRATION_FLAG, true);
      }
    } catch (error) {
      globalThis.handleError?.(error, 'ark-wallet.ts');
      console.log('ARK sdk 0.5 restore error:', error);
    }

    try {
      const report = await this._manager.migrateDeprecatedSignerVtxos();
      if (report.rotated || report.vtxos?.txid || report.boarding?.txid) {
        console.log('ARK deprecated-signer migration:', report);
      }
    } catch (error) {
      globalThis.handleError?.(error, 'ark-wallet.ts');
      console.log('ARK deprecated-signer migration error:', error);
    }

    await this._sweepStuckHtlcs(true);
  }

  /** Mainnet Arkade only. The preview solver card is a bitcoin card. */
  private _lightningEnabled(): boolean {
    try {
      return new URL(this._arkServerUrl).hostname === 'arkade.computer';
    } catch {
      return false;
    }
  }

  private async _startLightning(storage: NamespacedStorage): Promise<void> {
    const wallet = this._wallet;
    if (!wallet || !this._lightningEnabled()) return;

    let client: SwapClient | undefined;
    try {
      client = createSwapClient({
        wallet,
        repository: new LayerzAssetSwapRepository(storage),
        // Pinned like Arkade Wallet: the solver is not in the registry. See ark-lightning.ts.
        discovery: {
          localCards: [{ card: ARK_LIGHTNING_SOLVER_CARD, network: 'bitcoin' }],
        },
      });
      const bounds = { minSat: ARK_LIGHTNING_MIN_SATS, maxSat: ARK_LIGHTNING_MAX_SATS, maxZeroConfSat: 0 };
      this._lightningLimits = { receive: bounds, send: { ...bounds } };
      this._lightning = client;
      // Restore of in-flight swaps continues after init. A dead relay must not freeze the wallet.
      void client.ready.catch((error) => {
        globalThis.handleError?.(error, 'ark-wallet.ts');
        console.log('ARK lightning restore error:', error);
      });
    } catch (error) {
      globalThis.handleError?.(error, 'ark-wallet.ts');
      console.log('ARK lightning init error:', error);
      if (this._lightning === client) {
        this._lightning = undefined;
        this._lightningLimits = undefined;
      }
      await client?.[Symbol.asyncDispose]().catch((disposeError) => {
        console.log('ARK lightning dispose error:', disposeError);
      });
    }
  }

  private _sweepStuckHtlcs(force: boolean): Promise<void> {
    const wallet = this._wallet;
    const namespace = this._namespace;
    if (!wallet || !namespace) return Promise.resolve();
    if (!force && Date.now() - this._lastHtlcSweep < HTLC_SWEEP_COOLDOWN_MS) return Promise.resolve();
    this._lastHtlcSweep = Date.now();

    const job = (async () => {
      try {
        await attachLegacyBoltzPreimages(wallet, namespace);
        await sweepStuckHtlcs(wallet);
      } catch (error) {
        globalThis.handleError?.(error, 'ark-wallet.ts');
        console.log('ARK HTLC sweep error:', error);
      }
    })();
    this._sweeping = job;
    void job.finally(() => {
      if (this._sweeping === job) this._sweeping = undefined;
    });
    return job;
  }

  async getOffchainBalance() {
    assert(this._wallet, 'Ark wallet not initialized');

    // Renewal and deprecated-signer migration run on the settle poll started in init.
    // This only retries HTLCs whose refund path was still shut.
    await this._sweepStuckHtlcs(false);

    const balance = await this._wallet.getBalance();
    await this._populateArkTokenCacheFromWalletBalance(balance);
    this._lastBalanceFetch = Date.now();
    return balance.available;
  }

  /** Full re-sync from the indexer now. */
  async resyncFromIndexer() {
    assert(this._wallet, 'Ark wallet not initialized');
    await this._wallet.restore();
    return this.getOffchainBalance();
  }

  private async _populateArkTokenCacheFromWalletBalance(balance: WalletBalance): Promise<void> {
    assert(this._wallet, 'Ark wallet not initialized');
    const assets = balance.assets ?? [];
    const cached: CachedTokenInfo[] = [];

    for (const { assetId, amount } of assets) {
      if (amount <= 0n) continue;

      let name = `${assetId.slice(0, 16)}…`;
      let symbol = '';
      let decimals = 0;
      let logoURI: string | undefined;

      try {
        const details = await this._wallet.assetManager.getAssetDetails(assetId);
        const m = details?.metadata;
        if (m) {
          if (typeof m.name === 'string' && m.name.length > 0) name = m.name;
          if (typeof m.ticker === 'string' && m.ticker.length > 0) symbol = m.ticker;
          if (typeof m.decimals === 'number') decimals = m.decimals;
          if (typeof m.icon === 'string' && m.icon.length > 0) logoURI = m.icon;
        }
      } catch (error) {
        globalThis.handleError?.(error, 'ark-wallet.ts');
      }

      if (!symbol) symbol = 'ASSET';

      cached.push({
        id: assetId,
        chainId: 0,
        name,
        decimals,
        symbol,
        logoURI,
        balance: String(amount),
      });
    }

    this._arkTokenBalances = cached;
    this._lastTokensFetch = Date.now();
  }

  async fetchTokenBalances(): Promise<void> {
    if (this._lastBalanceFetch > 0 && Date.now() - this._lastBalanceFetch > 5_000) {
      // tokens are fetched in `getOffchainBalance`, but since it was called a long time ago lets call it again
      // so we wont have stale data
      await this.getOffchainBalance();
    }
  }

  getTokenBalances(): CachedTokenInfo[] {
    if (!this._wallet) throw new Error('Ark wallet not initialized');
    return this._arkTokenBalances;
  }

  async transferToken(tokenId: string, amount: bigint, address: string, _memo?: string): Promise<string> {
    assert(this._wallet, 'Ark wallet not initialized');
    if (amount < 0n) throw new Error('Invalid amount');

    return await this._wallet.send({
      address,
      assets: [{ assetId: tokenId, amount }],
    });
  }

  async pay(address: string, amount: number): Promise<string> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');

    console.log(`paying ${amount} sat...`);
    return await this._wallet.send({
      address,
      amount,
    });
  }

  async getOffchainReceiveAddress(): Promise<string> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');

    const address = await this._wallet.getAddress();
    return address;
  }

  async getCommonTransactions(): Promise<CommonTransaction[]> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');

    const transactions = await this._wallet.getTransactionHistory();

    const commonTransactions: CommonTransaction[] = [];

    for (const transaction of transactions) {
      if (!transaction.key.arkTxid) continue; // here we only show ark transactions

      const rawCreatedAt = transaction.createdAt ?? 0; // 0 when tx is still pending
      const isPending = rawCreatedAt === 0;
      const createdAt = isPending ? new Date().getTime() : rawCreatedAt;
      const timestamp = Math.floor(createdAt / 1000);

      const tokenTransfers: CommonTokenTransfer[] = [];

      for (const a of transaction.assets || []) {
        const aDetails = await this._wallet.assetManager.getAssetDetails(a.assetId);
        tokenTransfers.push({
          tokenId: a.assetId,
          amount: Number(a.amount),
          decimals: aDetails.metadata?.decimals || 0,
          name: aDetails.metadata?.name,
          symbol: aDetails.metadata?.ticker,
          logoURI: aDetails.metadata?.icon,
        });
      }

      commonTransactions.push({
        network: this._arkServerUrl.includes('mutiny') ? NETWORK_ARK_MUTINYNET : NETWORK_ARK, // hacky
        txid: transaction.key.arkTxid,
        timestamp,
        direction: transaction.type === TxType.TxSent ? 'send' : 'receive',
        amount: transaction.amount,
        tokenTransfers,
        status: isPending ? 'pending' : 'confirmed',
        confirmations: isPending ? 0 : 1,
      });
    }

    return commonTransactions;
  }

  async createLightningInvoice(amountSats: number, _memo: string): Promise<createLightningInvoiceResponse> {
    assert(this._lightning, 'Ark Lightning not initialized');
    const limits = await this.fetchLightningLimits();
    if (amountSats < limits.receive.minSat || amountSats > limits.receive.maxSat) {
      throw new Error(`Lightning amount must be between ${limits.receive.minSat} and ${limits.receive.maxSat} sats`);
    }

    // The solver mints the invoice. It does not carry a payer-visible memo.
    // `receive` pins amountOn 'take', so `give` is what the payer sends and the difference is the fee.
    const request = await this._lightning.receive({ via: 'lightning', amount: BigInt(amountSats) });
    const credited = BigInt(amountSats);
    const asked = request.give.amount;
    const serviceFeeSat = Number(asked > credited ? asked - credited : 0n);

    return {
      invoice: request.artifact.bolt11,
      serviceFeeSat,
    };
  }

  fetchLightningLimits(): Promise<LightningPaymentLimitsResponse> {
    assert(this._lightningLimits, 'Ark Lightning not initialized');
    return Promise.resolve(this._lightningLimits);
  }

  async isInvoicePaid(invoice: string): Promise<boolean> {
    return this.isInvoicePaidByHash(paymentHashOfInvoice(invoice));
  }

  async isInvoicePaidByHash(preimageHash: string): Promise<boolean> {
    assert(this._lightning, 'Ark Lightning not initialized');
    if (!preimageHash) throw new Error('No preimage hash provided');

    const target = preimageHash.toLowerCase();
    const swaps = await this._lightning.swaps();
    return swaps.some((swap) => swap.outcome === 'claimed' && paymentHashOfSwap(swap) === target);
  }

  async payLightningInvoice(invoice: string, maxFeePercentage: number = 1): Promise<boolean> {
    assert(this._lightning, 'Ark Lightning not initialized');
    const decoded = bolt11.decode(invoice);
    if (!decoded.satoshis) throw new Error('Cant pay zero-amount invoices');

    const maxFeeSats = BigInt(Math.max(1, Math.ceil((decoded.satoshis * maxFeePercentage) / 100)));
    const result = await this._lightning.pay(invoice, {
      maxFee: { amount: maxFeeSats, asset: btcOn('arkade', 'bitcoin') },
    });
    if (result.kind !== 'swap') throw new Error('expected a lightning swap');
    return true;
  }

  allowLightning() {
    return !!this._lightning;
  }

  async getOnchainDepositAddress(): Promise<string> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');

    return await this._wallet.getBoardingAddress();
  }

  async getCommonSwaps(): Promise<CommonSwap[]> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');
    if (!BlueElectrum.mainConnected) await BlueElectrum.connectMain();

    const swaps: CommonSwap[] = [];
    const network = this._arkServerUrl.includes('mutinynet') ? NETWORK_ARK_MUTINYNET : NETWORK_ARK;
    const transactions = await this._wallet.getTransactionHistory();

    // unclaimed swaps
    const unclaimedTxs = transactions.filter((tx) => tx.key.boardingTxid && !tx.settled);
    const txs1 = await BlueElectrum.multiGetTransactionByTxid([...unclaimedTxs.map((tx) => tx.key.boardingTxid)], true);
    const unclaimedSwaps: CommonSwap[] = unclaimedTxs.map((tx) => {
      const txDetails = txs1[tx.key.boardingTxid];
      const timestamp = tx.createdAt || new Date().getTime();
      const confirmations = txDetails.confirmations ?? 0;
      const claimable = confirmations >= 1; // can be claimed once it's unconfirmed
      return {
        network,
        id: tx.key.boardingTxid,
        status: claimable ? 'claimable' : 'pending',
        amount: tx.amount,
        timestamp,
        direction: 'receive',
        // we only want to show confirmations for 'pending' swaps
        confirmations: !claimable ? confirmations : undefined,
        targetConfirmations: !claimable ? 1 : undefined,
      };
    });
    swaps.push(...unclaimedSwaps);

    // claimed swaps
    const claimedTxs = transactions.filter((tx) => tx.key.boardingTxid && tx.settled);
    const claimedSwaps: CommonSwap[] = claimedTxs.map((tx) => {
      const timestamp = tx.createdAt || new Date().getTime();
      return {
        network,
        id: tx.key.boardingTxid,
        status: 'confirmed',
        timestamp,
        amount: tx.amount,
        direction: 'receive',
      };
    });
    swaps.push(...claimedSwaps);

    return swaps;
  }

  async getSettledBoardingAmount(boardingTxid: string): Promise<{ txid: string; creditAmountSats: number } | null> {
    if (!this._wallet) return null;
    const txs = await this._wallet.getTransactionHistory();
    const tx = txs.find((t) => t.key.boardingTxid === boardingTxid && t.settled);
    if (!tx) return null;
    return { txid: tx.key.arkTxid || tx.key.commitmentTxid, creditAmountSats: tx.amount };
  }

  async claimDepositArk(txid: string): Promise<{ txid: string; creditAmountSats?: number }> {
    if (!this._wallet) throw new Error('Ark wallet not initialized');

    const boardingUtxos = (await this._wallet.getBoardingUtxos()).filter((utxo) => utxo.txid === txid);
    const { fees } = await this._wallet.arkProvider.getInfo();

    const resultTxid = await new Ramps(this._wallet).onboard(fees, boardingUtxos);

    // Look up the post-fee credited amount from the resulting VTXO
    // Retry with delay — indexer may not have processed the new VTXO immediately
    let creditAmountSats: number | undefined;
    try {
      for (let i = 0; i < 5; i++) {
        await sleep(2000);
        const txs = await this._wallet.getTransactionHistory();
        const resultTx = txs.find((tx) => tx.key.arkTxid === resultTxid || tx.key.commitmentTxid === resultTxid);
        if (resultTx) {
          creditAmountSats = resultTx.amount;
          break;
        }
      }
    } catch (e) {
      // Non-critical — dedup will still work via receiveTransferId
      /* ignore */
    }

    return { txid: resultTxid, creditAmountSats };
  }

  /**
   * Static method to validate ARK addresses
   * Uses ArkAddress.decode from @arkade-os/sdk to validate the address format
   * @param address The address to validate
   * @returns true if the address is valid, false otherwise
   */
  static isAddressValid(address: string): boolean {
    try {
      ArkAddress.decode(address);
      return true;
    } catch (error) {
      return false;
    }
  }

  isAddressValid(address: string): boolean {
    return ArkWallet.isAddressValid(address);
  }
}

function paymentHashOfInvoice(invoice: string): string {
  const decoded = bolt11.decode(invoice);
  const hash = decoded.tags.find((tag) => tag.tagName === 'payment_hash')?.data;
  if (typeof hash !== 'string' || hash.length === 0) throw new Error('Payment hash not found in invoice');
  return hash.toLowerCase();
}

function paymentHashOfSwap(swap: Swap): string | undefined {
  if (swap.lock?.hash) return swap.lock.hash.toLowerCase();
  if (swap.artifact?.kind === 'invoice') {
    try {
      return paymentHashOfInvoice(swap.artifact.bolt11);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
