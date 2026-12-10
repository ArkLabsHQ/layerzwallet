import assert from 'assert';
import { beforeEach, test } from 'vitest';
import { ArkWallet } from '../../class/wallets/ark-wallet';
import { IStorage } from '../../types/IStorage';
import { NETWORK_ARK } from '../../types/networks';

// In-memory storage — do not persist under /tmp; stale VTXO caches survive CI/local
// reruns and block incremental sync after Arkade server signer rotation.
const storageCache: Record<string, string> = {};
const storageMock: IStorage = {
  async setItem(key: string, value: string) {
    storageCache[key] = value;
  },

  async getItem(key: string) {
    return storageCache[key] ?? '';
  },
};

beforeEach(() => {
  for (const key of Object.keys(storageCache)) {
    delete storageCache[key];
  }
});

test.skip('ark mutinynet can check balance', async (context) => {
  if (!process.env.TEST_MNEMONIC) {
    console.warn('TEST_MNEMONIC not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  await w.init(storageMock);

  const offchainBalance = await w.getOffchainBalance();

  assert.ok(offchainBalance >= 666);
});

test('ark mainnet can check balance', async (context) => {
  if (!process.env.TEST_MNEMONIC) {
    console.warn('TEST_MNEMONIC not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  w.setArkadeNetwork(NETWORK_ARK);
  await w.init(storageMock);

  const offchainBalance = await w.getOffchainBalance();

  assert.ok(offchainBalance >= 6, `only have ${offchainBalance}`);
});

// muted because there is no actual data in mock storage after our storage migration
test.skip('ark mainnet can check if our invoice is paid', async (context) => {
  if (!process.env.TEST_MNEMONIC) {
    console.warn('TEST_MNEMONIC not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  w.setArkadeNetwork(NETWORK_ARK);
  await w.init(storageMock);

  // TODO: put data in storage

  const isPaid = await w.isInvoicePaid(
    'lnbc5u1p5ddkvzpp5edvmfczyxgd0j2t4xkg7raye4l5c0cfknya3jtmpsuy0hvvzm8dsdqsgaf57nfqfaxy7nz0cqz95xqyp2xqsp5farygz7rdact335vzuvrfywz9rpnqp7pnlugf2dj3whxy70degeq9qxpqysgq6gpcaggx43hpyr7gr8wlh52q6qphntnpyuk9xx5c9mrhmlgh48c4dcyrn2ufmr6peux6ncr2ky2ftas2yav8l8e5zzrpgjj4zpg8fqqqqhpvp8'
  );

  assert.ok(isPaid);
});

test('ark mainnet switch accounts', async (context) => {
  if (!process.env.TEST_MNEMONIC) {
    console.warn('TEST_MNEMONIC not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  w.setArkadeNetwork(NETWORK_ARK);
  await w.init(storageMock);

  //

  const receive0 = await w.getOffchainReceiveAddress();
  assert.ok(receive0);

  w.setAccountNumber(1);
  await w.init(storageMock);
  assert.ok(await w.getOffchainReceiveAddress());
  assert.ok(receive0 !== (await w.getOffchainReceiveAddress()));

  w.setAccountNumber(0);
  await w.init(storageMock);

  assert.ok(receive0 === (await w.getOffchainReceiveAddress()));
});

test.skip('ark mainnet can create lightning invoice', async (context) => {
  if (!process.env.TEST_MNEMONIC) {
    console.warn('TEST_MNEMONIC not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  w.setArkadeNetwork(NETWORK_ARK);

  await w.init(storageMock);

  const offchainBalance = await w.getOffchainBalance();
  console.log({ offchainBalance });

  await w.createLightningInvoice(500, 'GSOM OLOLO');
});

// Spends real sats: run by hand with TEST_MNEMONIC (a funded mainnet Arkade wallet) and
// TEST_LN_INVOICE (a fresh BOLT11 of at least 335 sats, the beta-solver card's minimum).
test.skip('ark mainnet can pay lightning invoice', async (context) => {
  if (!process.env.TEST_MNEMONIC || !process.env.TEST_LN_INVOICE) {
    console.warn('TEST_MNEMONIC or TEST_LN_INVOICE not set, skipping');
    context.skip();
    return;
  }

  const w = new ArkWallet();
  w.setSecret(process.env.TEST_MNEMONIC);
  w.setArkadeNetwork(NETWORK_ARK);
  await w.init(storageMock);
  try {
    console.log({ offchainBalance: await w.getOffchainBalance(), limits: (await w.fetchLightningLimits()).send });
    assert.strictEqual(await w.payLightningInvoice(process.env.TEST_LN_INVOICE), true);
  } finally {
    await w.dispose();
  }
});
