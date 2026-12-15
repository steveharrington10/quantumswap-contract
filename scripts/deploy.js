#!/usr/bin/env node
// Deploys QuantumSwapToken to a QuantumCoin network and verifies the result.
//
// Dry run by default: prints the plan (deployer, arguments, resulting supply,
// predicted address, gas estimate) and sends nothing. Pass --broadcast to deploy.
//
// Configuration (environment variables):
//   QC_RPC_URL        RPC endpoint (required), e.g. https://public.rpc.quantumcoinapi.com
//   QC_CHAIN_ID       chain id (default 123123)
//   QC_KEYSTORE       path to the deployer's encrypted wallet JSON (required)
//   QC_KEY_PASSWORD   its password (prompted for if not set)
//   TOKEN_NAME        token name     (required)
//   TOKEN_SYMBOL      token symbol   (required)
//   TOKEN_SUPPLY      supply in WHOLE tokens, e.g. 1000000000 (required)
//   TOKEN_DECIMALS    decimals (default 18)
//
// Mainnet and the local devnet share chain id 123123, so any RPC that is not
// localhost is treated as live: --broadcast then asks you to type the token
// symbol before sending.
//
// Usage:
//   node scripts/deploy.js               # dry run
//   node scripts/deploy.js --broadcast   # deploy and verify
//
// After a broadcast, a record is written to deployments/<chainId>-<address>.json
// (deployments/devnet/ for a localhost RPC; that folder is git-ignored).
// The deployer receives the ENTIRE supply: use a secure (ideally multisig-controlled) account.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const qc = require("quantumcoin");
const { Initialize, Config } = require("quantumcoin/config");
const qcSolc = require("./qc-solc");

const BROADCAST = process.argv.includes("--broadcast");
const TX_TIMEOUT_MS = 600_000;
const MAX_WHOLE_SUPPLY = 10n ** 15n; // mirrors the contract's MAX_WHOLE_SUPPLY
const MAX_DECIMALS = 18; // mirrors the contract's MAX_DECIMALS

function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`environment variable ${name} is required`);
  return value.trim();
}

function prompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.includes(question)) rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

async function rpcChainId(rpcUrl) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`eth_chainId: ${body.error.message}`);
  return Number(body.result);
}

function formatUnits(value, decimals) {
  const base = 10n ** BigInt(decimals);
  const whole = (value / base).toLocaleString("en-US");
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function readConfig() {
  const supplyText = requireEnv("TOKEN_SUPPLY").replace(/[_,]/g, "");
  if (!/^\d+$/.test(supplyText)) throw new Error("TOKEN_SUPPLY must be a whole number of tokens");
  const decimals = Number(process.env.TOKEN_DECIMALS || 18);
  const config = {
    rpcUrl: requireEnv("QC_RPC_URL"),
    chainId: Number(process.env.QC_CHAIN_ID || 123123),
    keystore: requireEnv("QC_KEYSTORE"),
    live: !["127.0.0.1", "localhost", "[::1]"].includes(new URL(requireEnv("QC_RPC_URL")).hostname),
    name: requireEnv("TOKEN_NAME"),
    symbol: requireEnv("TOKEN_SYMBOL"),
    wholeSupply: BigInt(supplyText),
    decimals,
  };
  // Same limits as the constructor, checked early with clearer messages.
  if (config.wholeSupply < 1n || config.wholeSupply > MAX_WHOLE_SUPPLY) {
    throw new Error(`TOKEN_SUPPLY must be between 1 and ${MAX_WHOLE_SUPPLY} WHOLE tokens (not base units)`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new Error(`TOKEN_DECIMALS must be an integer from 0 to ${MAX_DECIMALS}`);
  }
  config.expectedSupply = config.wholeSupply * 10n ** BigInt(decimals);
  return config;
}

async function main() {
  const config = readConfig();

  // 1. Build with QuantumCoin's compiler and refuse a 20-byte-address build.
  const artifact = qcSolc.compileToken();
  if (artifact.warnings.length > 0) throw new Error("compiler reported warnings; run `npm run compile`");
  const masks = [...qcSolc.findAddressMasks(artifact.bytecode), ...qcSolc.findAddressMasks(artifact.deployedBytecode)];
  if (masks.length > 0) throw new Error("bytecode contains 20-byte address masks; wrong compiler");

  // 2. Connect and open the deployer wallet.
  await Initialize(new Config(config.chainId, config.rpcUrl));
  const provider = qc.getProvider(config.rpcUrl, config.chainId);
  const networkChainId = await rpcChainId(config.rpcUrl);
  if (networkChainId !== config.chainId) {
    throw new Error(`RPC chain id ${networkChainId} does not match QC_CHAIN_ID ${config.chainId}`);
  }
  const password = process.env.QC_KEY_PASSWORD || (await prompt("Keystore password: ", { hidden: true }));
  const wallet = qc.Wallet.fromEncryptedJsonSync(fs.readFileSync(config.keystore, "utf8"), password, provider);

  // 3. Build the deployment transaction and predict the address.
  const args = [config.name, config.symbol, config.wholeSupply, config.decimals];
  const factory = new qc.ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const data = factory.getDeployTransaction(...args).data;
  const nonce = await provider.getTransactionCount(wallet.address, "latest");
  const predicted = qc.getCreateAddress({ from: wallet.address, nonce });
  const gasEstimate = await provider.estimateGas({ from: wallet.address, data }); // also reverts on bad args
  const gasLimit = (gasEstimate * 12n) / 10n;
  const coinBalance = await provider.getBalance(wallet.address);

  console.log("QuantumSwapToken deployment plan");
  console.log(`  network         ${config.rpcUrl} (chain ${config.chainId})${config.live ? "  ** LIVE NETWORK **" : "  (local devnet)"}`);
  console.log(`  compiler        ${qcSolc.compilerVersion()} (optimizer runs ${qcSolc.SETTINGS.optimizer.runs})`);
  console.log(`  deployer        ${wallet.address}`);
  console.log(`  deployer coins  ${formatUnits(coinBalance, 18)} Q`);
  console.log(`  name / symbol   ${config.name} / ${config.symbol}`);
  console.log(`  decimals        ${config.decimals}`);
  console.log(`  supply          ${formatUnits(config.expectedSupply, config.decimals)} ${config.symbol}`);
  console.log(`                  (${config.expectedSupply} base units, all minted to the deployer)`);
  console.log(`  nonce           ${nonce}`);
  console.log(`  token address   ${predicted}`);
  console.log(`  gas             estimate ${gasEstimate}, limit ${gasLimit}`);

  if (!BROADCAST) {
    console.log("\nDry run only: nothing was sent. Re-run with --broadcast to deploy.");
    return;
  }

  if (config.live) {
    const answer = await prompt(`\nType the token symbol (${config.symbol}) to deploy to ${config.rpcUrl}: `);
    if (answer.trim() !== config.symbol) throw new Error("confirmation did not match; aborted, nothing sent");
  }

  // 4. Broadcast.
  const tx = await wallet.sendTransaction({ data, nonce, gasLimit, value: 0n });
  console.log(`\nsent ${tx.hash}; waiting for confirmation...`);
  const receipt = await tx.wait(1, TX_TIMEOUT_MS);
  if (receipt.status !== 1) throw new Error(`deployment transaction reverted (${tx.hash})`);

  // 5. Verify the deployed contract (L-3: catch wrong arguments or wrong build).
  const token = new qc.Contract(predicted, artifact.abi, provider);
  const scalar = (v) => (Array.isArray(v) ? v[0] : v);
  const checks = [];
  const check = (label, ok, detail) => checks.push({ label, ok, detail });

  const code = String(await provider.getCode(predicted)).toLowerCase();
  check("runtime bytecode matches build", code === artifact.deployedBytecode.toLowerCase(), `${code.length / 2 - 1} bytes`);
  check("name", scalar(await token.name()) === config.name, scalar(await token.name()));
  check("symbol", scalar(await token.symbol()) === config.symbol, scalar(await token.symbol()));
  check("decimals", Number(scalar(await token.decimals())) === config.decimals, String(scalar(await token.decimals())));
  const supply = BigInt(scalar(await token.totalSupply()));
  check("totalSupply", supply === config.expectedSupply, String(supply));
  const deployerBalance = BigInt(scalar(await token.balanceOf(wallet.address)));
  check("deployer holds entire supply", deployerBalance === supply, String(deployerBalance));
  const mintLogs = (receipt.logs || []).filter((log) => String(log.address).toLowerCase() === predicted.toLowerCase());
  check("one mint Transfer event", mintLogs.length === 1, `${mintLogs.length} log(s)`);

  console.log("\nPost-deploy verification");
  for (const c of checks) console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.label} (${c.detail})`);

  // 6. Record the deployment (needed for explorer source verification).
  const record = {
    contract: qcSolc.TOKEN_NAME,
    address: predicted,
    chainId: config.chainId,
    rpcUrl: config.rpcUrl,
    deployer: wallet.address,
    transactionHash: tx.hash,
    blockNumber: receipt.blockNumber,
    constructorArgs: { name: config.name, symbol: config.symbol, wholeSupply: String(config.wholeSupply), decimals: config.decimals },
    totalSupplyBaseUnits: String(supply),
    compiler: { ...qcSolc.compilerPackage(), reportedVersion: qcSolc.compilerVersion() },
    settings: qcSolc.SETTINGS,
    sourceSha256: qcSolc.sha256(fs.readFileSync(qcSolc.TOKEN_SOURCE)),
    binRuntimeSha256: qcSolc.sha256(artifact.deployedBytecode.slice(2)),
    verification: checks,
    deployedAt: new Date().toISOString(),
  };
  // Local devnet runs go to an ignored subfolder so they never mix with real records.
  const outDir = path.join(qcSolc.ROOT, "deployments", ...(config.live ? [] : ["devnet"]));
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${config.chainId}-${predicted}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`\nrecord written to ${outFile}`);

  if (checks.some((c) => !c.ok)) {
    throw new Error("post-deploy verification FAILED: do not use this deployment");
  }
  console.log(`\nQuantumSwapToken deployed and verified at ${predicted}`);
}

main().catch((error) => {
  console.error(`\ndeploy failed: ${error.message || error}`);
  process.exitCode = 1;
});
