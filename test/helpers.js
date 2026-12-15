// Devnet test helpers (trimmed from v2-core/test/helpers.js).
// Tests run against a live local QuantumCoin devnet started by scripts/devnet.js.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const qc = require("quantumcoin");
const { Initialize, Config } = require("quantumcoin/config");
const qcSolc = require("../scripts/qc-solc");

const IS_WINDOWS = process.platform === "win32";
const rpcUrl = process.env.QC_RPC_URL || "http://127.0.0.1:18545";
const chainId = Number(process.env.QC_CHAIN_ID || 123123);
const devnetDir =
  process.env.QC_DEVNET_DIR || (IS_WINDOWS ? "C:\\devnet" : path.join(os.homedir(), "quantumcoin-devnet"));
// Well-known password of the devnet's pre-funded test account (devnet only).
const password = process.env.QC_KEY_PASSWORD || "QuantumCoinExample123!";
const FUNDED_ACCOUNT = "1a846abe71c8b989e8337c55d608be81c28ab3b2e40c83eaa2a68d516049aec6";
const TX_TIMEOUT_MS = 600_000;

// Work around a quantumcoin.js encoding bug (see v2-core/test/helpers.js):
// encodeFunctionData(name, args) normalizes narrow integer types to uint256 and
// can derive a wrong selector. Resolving the fragment first avoids it.
const _encodeFunctionData = qc.Interface.prototype.encodeFunctionData;
qc.Interface.prototype.encodeFunctionData = function (fragment, values) {
  const frag = typeof fragment === "string" ? this.getFunction(fragment) : fragment;
  return _encodeFunctionData.call(this, frag, values);
};

// Same normalization bug affects event decoding; decode static single-word
// events (Transfer, Approval) directly from topics/data instead.
function isStaticWordType(type) {
  return type === "address" || type === "bool" || /^u?int(\d+)?$/.test(type) || /^bytes(\d+)$/.test(type);
}
function decodeWord(type, hexWord) {
  const word = hexWord.toLowerCase();
  if (type === "bool") return BigInt(word) !== 0n;
  if (/^int/.test(type)) return BigInt.asIntN(256, BigInt(word));
  if (/^uint/.test(type)) return BigInt(word);
  return word; // address (32 bytes on QuantumCoin) and bytesN stay hex
}
const _decodeEventLog = qc.Interface.prototype.decodeEventLog;
qc.Interface.prototype.decodeEventLog = function (eventFragment, topics, data) {
  const name = typeof eventFragment === "string" ? eventFragment : eventFragment && eventFragment.name;
  const frag = this.getEvent(name);
  const inputs = Array.isArray(frag.inputs) ? frag.inputs : [];
  if (!inputs.every((input) => isStaticWordType(String(input.type)))) {
    return _decodeEventLog.call(this, eventFragment, topics, data);
  }
  const body = String(data).replace(/^0x/, "");
  const words = [];
  for (let i = 0; i + 64 <= body.length; i += 64) words.push(`0x${body.slice(i, i + 64)}`);
  let topicIndex = 1;
  let wordIndex = 0;
  return inputs.map((input) =>
    decodeWord(String(input.type), input.indexed ? String(topics[topicIndex++]) : words[wordIndex++])
  );
};

function findKeystore() {
  if (process.env.QC_KEYSTORE) return process.env.QC_KEYSTORE;
  const candidates = [path.join(devnetDir, FUNDED_ACCOUNT, FUNDED_ACCOUNT), path.join(devnetDir, FUNDED_ACCOUNT)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error("No devnet keystore found; run `npm run devnet` or set QC_KEYSTORE");
}

let contextPromise;
function getContext() {
  if (!contextPromise) {
    contextPromise = (async () => {
      await Initialize(new Config(chainId, rpcUrl));
      const provider = qc.getProvider(rpcUrl, chainId);
      const wallet = qc.Wallet.fromEncryptedJsonSync(fs.readFileSync(findKeystore(), "utf8"), password, provider);
      return { provider, wallet };
    })();
  }
  return contextPromise;
}

let artifact;
function tokenArtifact() {
  if (!artifact) artifact = qcSolc.compileToken();
  return artifact;
}

/** Creation calldata for QuantumSwapToken(name, symbol, wholeSupply, decimals). */
async function deployData(args, signer) {
  const { wallet } = await getContext();
  const { abi, bytecode } = tokenArtifact();
  const factory = new qc.ContractFactory(abi, bytecode, signer || wallet);
  return factory.getDeployTransaction(...args).data;
}

/** Deploys the token; returns { token, receipt }. */
async function deployToken(args, signer) {
  const { provider, wallet } = await getContext();
  const from = signer || wallet;
  const data = await deployData(args, from);
  const nonce = await provider.getTransactionCount(from.address, "latest");
  const expectedAddress = qc.getCreateAddress({ from: from.address, nonce });
  const tx = await from.sendTransaction({ data, nonce, gasLimit: 2_000_000n, value: 0n });
  const receipt = await tx.wait(1, TX_TIMEOUT_MS);
  assert.equal(receipt.status, 1, "deployment reverted");
  assert.ok((await provider.getCode(expectedAddress)).length > 2, "no code at deployed address");
  return { token: new qc.Contract(expectedAddress, tokenArtifact().abi, from), receipt };
}

/** Sends a transaction and asserts success; returns the receipt. */
async function send(txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait(1, TX_TIMEOUT_MS);
  assert.equal(receipt.status, 1, "transaction reverted");
  return receipt;
}

/** eth_call of a state-changing method (no state change), from `from` (default: funded wallet). */
async function staticCall(contract, method, args = [], from) {
  const { provider, wallet } = await getContext();
  const data = contract.interface.encodeFunctionData(method, args);
  return provider.call({ from: from || wallet.address, to: contract.target, data });
}

/** Raw eth_call with arbitrary calldata and optional native-coin value. */
async function rawCall({ to, data = "0x", value = 0n, from }) {
  const { provider, wallet } = await getContext();
  return provider.call({ from: from || wallet.address, to, data, value });
}

/**
 * Asserts that `promise` is rejected by an EVM revert that carries no reason
 * string (no fallback, non-payable, malformed calldata). A client-side or
 * network error (e.g. "fetch failed") does NOT count, so the test cannot pass
 * just because the node is unreachable; nor does a revert with a QSWAP reason.
 */
async function expectBareRevert(promise, label = "call") {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${label} to revert, but it succeeded`);
  const text = errorText(error);
  assert.ok(/execution reverted/i.test(text), `expected an EVM revert for ${label}, got: ${text.slice(0, 300)}`);
  assert.ok(!text.includes("QSWAP:"), `expected a revert without a reason for ${label}, got: ${text.slice(0, 300)}`);
}

const TRUE_WORD = `0x${"0".repeat(63)}1`;

/** eth_call of a state-changing method; asserts it succeeds and returns ABI-encoded `true`. */
async function expectReturnsTrue(contract, method, args = [], from) {
  const result = String(await staticCall(contract, method, args, from)).toLowerCase();
  assert.equal(result, TRUE_WORD, `${method} must return true, got ${result}`);
}

/**
 * Broadcasts a transaction that must revert ON-CHAIN (explicit gas limit, so the
 * node's gas estimation cannot reject it first). Asserts the receipt status is 0
 * and that no event was emitted. `txFactory` returns the send promise.
 */
async function sendExpectOnChainRevert(txFactory) {
  let receipt;
  try {
    const tx = await txFactory();
    receipt = await tx.wait(1, TX_TIMEOUT_MS);
  } catch (error) {
    // Some SDK versions throw on a failed receipt: take the receipt from the error.
    receipt = error && (error.receipt || (error.info && error.info.receipt));
    if (!receipt) throw new Error(`expected an on-chain revert receipt, got: ${errorText(error).slice(0, 500)}`);
  }
  assert.equal(Number(receipt.status), 0, "transaction was expected to revert on-chain");
  assert.equal((receipt.logs || []).length, 0, "a reverted transaction must not emit events");
  return receipt;
}

/** eth_call of a contract creation (no state change). Resolves to the runtime code. */
async function staticDeploy(args, value = 0n) {
  const { provider, wallet } = await getContext();
  return provider.call({ from: wallet.address, data: await deployData(args), value });
}

/**
 * Asserts that `promise` rejects, and that the error carries `reason`
 * (the require() message). The devnet RPC returns revert reasons for eth_call.
 */
async function expectRevert(promise, reason) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected revert "${reason}", but the call succeeded`);
  const text = errorText(error);
  assert.ok(text.includes(reason), `expected revert reason "${reason}", got: ${text.slice(0, 500)}`);
}

// Collects every message and revert-data string in an error object, decoding
// ABI-encoded Error(string) revert data if the reason is not in plain text.
function errorText(error) {
  const parts = [];
  const seen = new Set();
  (function walk(value, depth) {
    if (value == null || depth > 5 || seen.has(value)) return;
    if (typeof value === "string") {
      parts.push(value);
      const m = value.match(/0x08c379a0[0-9a-fA-F]+/);
      if (m) parts.push(decodeErrorString(m[0]));
      return;
    }
    if (typeof value !== "object") return;
    seen.add(value);
    for (const key of Object.getOwnPropertyNames(value)) walk(value[key], depth + 1);
  })(error, 0);
  return parts.join(" | ");
}

function decodeErrorString(hex) {
  try {
    const body = hex.slice(10);
    const length = Number(BigInt(`0x${body.slice(64, 128)}`));
    return Buffer.from(body.slice(128, 128 + length * 2), "hex").toString("utf8");
  } catch {
    return "";
  }
}

/** Creates a random wallet funded with enough native coin for ~2M gas. */
async function newFundedWallet() {
  const { provider, wallet } = await getContext();
  const other = qc.Wallet.createRandom(provider);
  let amount = 10n ** 22n;
  try {
    const feeData = await provider.getFeeData(wallet);
    if (feeData && feeData.gasPrice) amount = feeData.gasPrice * 2_000_000n;
  } catch {
    // keep the fallback amount
  }
  await send(wallet.sendTransaction({ to: other.address, value: amount, gasLimit: 100_000n }));
  return other;
}

/**
 * Decodes every log `contract` emitted in `receipt`, in log order.
 * Logs whose topic0 is not an event of the ABI are an error, and so is a log
 * that matches an ABI event but fails to decode: decode problems can never
 * silently turn into "event not emitted".
 */
function decodeLogs(receipt, contract) {
  const byTopic = new Map();
  for (const fragment of contract.interface.abi.filter((f) => f.type === "event")) {
    byTopic.set(String(contract.interface.getEvent(fragment.name).topicHash).toLowerCase(), fragment.name);
  }
  const decoded = [];
  for (const log of receipt.logs || []) {
    if (lower(log.address) !== lower(contract.target)) continue;
    const name = byTopic.get(lower(log.topics[0]));
    assert.ok(name, `log with unknown topic ${log.topics[0]} emitted by the token`);
    const parsed = contract.interface.parseLog({ topics: [...log.topics], data: log.data });
    assert.ok(parsed && parsed.name === name, `failed to decode ${name} log`);
    decoded.push(parsed);
  }
  return decoded;
}

/** Returns the decoded `eventName` events emitted by `contract` in `receipt`. */
function parseEvents(receipt, contract, eventName) {
  return decodeLogs(receipt, contract).filter((event) => event.name === eventName);
}

function scalar(value) {
  return Array.isArray(value) ? value[0] : value;
}

function lower(address) {
  return String(address).toLowerCase();
}

const MaxUint256 = 2n ** 256n - 1n;
const ZERO_ADDRESS = `0x${"00".repeat(32)}`;

module.exports = {
  assert,
  qc,
  getContext,
  tokenArtifact,
  deployToken,
  send,
  staticCall,
  staticDeploy,
  rawCall,
  expectRevert,
  expectBareRevert,
  expectReturnsTrue,
  sendExpectOnChainRevert,
  decodeLogs,
  newFundedWallet,
  parseEvents,
  scalar,
  lower,
  MaxUint256,
  ZERO_ADDRESS,
};
