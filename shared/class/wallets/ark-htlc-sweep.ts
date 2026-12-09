import { ArkAddress, Estimator, toOffchainInputFeeParams, type ExtendedVirtualCoin, type IntentFeeConfig, type NormalizedExtendedVirtualCoin, type Wallet } from '@arkade-os/sdk';
import { hex } from '@scure/base';

import { NamespacedStorage } from './ark-repositories';

const HTLC_CONTRACT_TYPES = new Set(['vhtlc', 'vhtlc-v2']);

type HtlcSweepRow = {
  contract: { type: string };
  vtxos: ExtendedVirtualCoin[];
};

function unspentHtlcGroups(rows: readonly HtlcSweepRow[]): ExtendedVirtualCoin[][] {
  const groups: ExtendedVirtualCoin[][] = [];
  for (const row of rows) {
    if (!HTLC_CONTRACT_TYPES.has(row.contract.type)) continue;
    const live = row.vtxos.filter((vtxo) => vtxo.isSpent !== true);
    if (live.length > 0) groups.push(live);
  }
  return groups;
}

/** `assertVhtlcSpendableNow` throws a plain Error; both phrases are in that sentence. */
export function htlcSweepIsWaiting(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('cannot be spent yet') && message.includes('refund path opens');
}

function asSats(value: number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

function feeInput(vtxo: ExtendedVirtualCoin): NormalizedExtendedVirtualCoin {
  return {
    ...vtxo,
    isSwept: vtxo.isSwept === true,
    isPreconfirmed: vtxo.isPreconfirmed === true,
    isSpent: vtxo.isSpent === true,
    spentBy: vtxo.spentBy ?? '',
    commitmentTxIds: vtxo.commitmentTxIds ?? [],
  };
}

export function htlcSweepOutput(address: string, inputs: readonly ExtendedVirtualCoin[], intentFee: IntentFeeConfig, dustAmount: bigint): { address: string; amount: bigint } | undefined {
  const estimator = new Estimator(intentFee);
  const script = hex.encode(ArkAddress.decode(address).pkScript);
  let amount = 0n;
  for (const input of inputs) {
    const fee = asSats(estimator.evalOffchainInput(toOffchainInputFeeParams(feeInput(input))).satoshis);
    const net = asSats(input.value) - fee;
    if (net <= 0n) continue;
    amount += net;
  }
  if (amount <= 0n) return undefined;

  const outputFee = asSats(estimator.evalOffchainOutput({ amount, script }).satoshis);
  amount -= outputFee;
  if (amount <= 0n || amount < dustAmount) return undefined;
  return { address, amount };
}

export type HtlcSweepReport = { swept: number; waiting: number };

const BOLTZ_SWAP_KEYS = ['swaps:reverse', 'swaps:submarine', 'swaps:chain'] as const;
const PREIMAGE_HEX = /^[0-9a-fA-F]{64}$/;

type LegacyBoltzSwap = {
  preimage?: unknown;
  response?: {
    lockupAddress?: unknown;
    claimDetails?: { lockupAddress?: unknown };
    lockupDetails?: { lockupAddress?: unknown };
  };
};

export function preimagesFromLegacyBoltzSwaps(buckets: readonly unknown[][]): Map<string, string> {
  const byAddress = new Map<string, string>();
  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const entry of bucket) {
      if (!entry || typeof entry !== 'object') continue;
      const swap = entry as LegacyBoltzSwap;
      if (typeof swap.preimage !== 'string' || !PREIMAGE_HEX.test(swap.preimage)) continue;
      const preimage = swap.preimage.toLowerCase();
      for (const address of [swap.response?.lockupAddress, swap.response?.claimDetails?.lockupAddress, swap.response?.lockupDetails?.lockupAddress]) {
        if (typeof address === 'string' && address.length > 0) byAddress.set(address, preimage);
      }
    }
  }
  return byAddress;
}

export async function attachLegacyBoltzPreimages(wallet: Wallet, storage: NamespacedStorage): Promise<number> {
  const buckets = await Promise.all(BOLTZ_SWAP_KEYS.map((key) => storage.readJson<unknown[]>(key, [])));
  const byAddress = preimagesFromLegacyBoltzSwaps(buckets);
  if (byAddress.size === 0) return 0;

  const manager = await wallet.getContractManager();
  const contracts = await manager.getContracts({ type: [...HTLC_CONTRACT_TYPES] });
  let attached = 0;
  for (const contract of contracts) {
    const preimage = byAddress.get(contract.address);
    if (!preimage || contract.params?.preimage) continue;
    await manager.updateContractParams(contract.script, { preimage });
    attached += 1;
  }
  return attached;
}

export async function sweepStuckHtlcs(wallet: Wallet): Promise<HtlcSweepReport> {
  const manager = await wallet.getContractManager();
  const rows = await manager.getContractsWithVtxos({ type: [...HTLC_CONTRACT_TYPES] });
  const groups = unspentHtlcGroups(rows);
  if (groups.length === 0) return { swept: 0, waiting: 0 };

  const address = await wallet.getAddress();
  const { fees } = await wallet.arkProvider.getInfo();
  if (!fees?.intentFee) {
    console.log('ARK HTLC sweep skipped: operator did not publish intent fees');
    return { swept: 0, waiting: groups.length };
  }
  let swept = 0;
  let waiting = 0;

  for (const inputs of groups) {
    const output = htlcSweepOutput(address, inputs, fees.intentFee, wallet.dustAmount);
    if (!output) {
      waiting += inputs.length;
      continue;
    }

    try {
      const txid = await wallet.settle({ inputs, outputs: [output] });
      console.log(`ARK swept ${inputs.length} HTLC output(s) into ${output.address}: ${txid}`);
      swept += inputs.length;
    } catch (error) {
      if (htlcSweepIsWaiting(error)) {
        waiting += inputs.length;
        continue;
      }
      globalThis.handleError?.(error, 'ark-htlc-sweep.ts');
      console.log('ARK HTLC sweep error:', error);
      waiting += inputs.length;
    }
  }

  return { swept, waiting };
}
