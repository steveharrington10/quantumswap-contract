// QuantumSwapToken behaviour on a live QuantumCoin devnet (32-byte addresses).
// Start the devnet first: `npm run devnet` (npm test does this automatically).
//
// Revert cases are checked with eth_call so they do not cost blocks; every
// state change is a real transaction.
const { test, before } = require("node:test");
const {
  assert,
  getContext,
  deployToken,
  send,
  staticCall,
  staticDeploy,
  expectRevert,
  expectReturnsTrue,
  newFundedWallet,
  parseEvents,
  decodeLogs,
  tokenArtifact,
  scalar,
  lower,
  MaxUint256,
  ZERO_ADDRESS,
} = require("./helpers");

const NAME = "QuantumSwap";
const SYMBOL = "QSWAP";
const WHOLE_SUPPLY = 1_000_000_000n;
const DECIMALS = 18;
const SUPPLY = WHOLE_SUPPLY * 10n ** 18n;
const AMOUNT = 1000n * 10n ** 18n;
const GAS = { gasLimit: 200_000n };

let wallet; // deployer, holds the supply
let spender; // second funded account
let token;
let deployReceipt;

async function balance(address) {
  return BigInt(scalar(await token.balanceOf(address)));
}
async function allowance(owner, spenderAddress) {
  return BigInt(scalar(await token.allowance(owner, spenderAddress)));
}

before(async () => {
  ({ wallet } = await getContext());
  spender = await newFundedWallet();
  ({ token, receipt: deployReceipt } = await deployToken([NAME, SYMBOL, WHOLE_SUPPLY, DECIMALS]));
});

// ---------------------------------------------------------------- deployment

test("deployment: metadata, supply and deployer balance", async () => {
  assert.equal(scalar(await token.name()), NAME);
  assert.equal(scalar(await token.symbol()), SYMBOL);
  assert.equal(Number(scalar(await token.decimals())), DECIMALS);
  assert.equal(BigInt(scalar(await token.totalSupply())), SUPPLY);
  assert.equal(await balance(wallet.address), SUPPLY);
});

test("deployment: emits the mint Transfer from the zero address", () => {
  const [mint] = parseEvents(deployReceipt, token, "Transfer");
  assert.ok(mint, "mint Transfer event missing");
  assert.equal(lower(mint.args[0]), ZERO_ADDRESS);
  assert.equal(lower(mint.args[1]), lower(wallet.address));
  assert.equal(BigInt(mint.args[2]), SUPPLY);
});

test("deployment: on-chain runtime bytecode matches the QuantumCoin build byte-for-byte", async () => {
  const { provider } = await getContext();
  const code = String(await provider.getCode(token.target)).toLowerCase();
  assert.equal(code, tokenArtifact().deployedBytecode.toLowerCase());
});

test("constructor: rejects an empty name or symbol (I-2)", async () => {
  await expectRevert(staticDeploy(["", SYMBOL, WHOLE_SUPPLY, DECIMALS]), "QSWAP: empty name");
  await expectRevert(staticDeploy([NAME, "", WHOLE_SUPPLY, DECIMALS]), "QSWAP: empty symbol");
  // One character each is enough.
  assert.ok(String(await staticDeploy(["Q", "Q", WHOLE_SUPPLY, DECIMALS])).length > 2);
});

test("constructor: rejects zero supply (L-1)", async () => {
  await expectRevert(staticDeploy([NAME, SYMBOL, 0n, DECIMALS]), "QSWAP: zero supply");
});

test("constructor: rejects every decimals value above 18 (L-2)", async () => {
  // 256, 274, 4096 and 2**256-1 would be silently truncated to 0, 18, 0 and 255 if
  // the parameter were uint8; as uint256 they must all revert.
  for (const decimals of [19n, 255n, 256n, 274n, 512n, 4096n, MaxUint256]) {
    await expectRevert(staticDeploy([NAME, SYMBOL, WHOLE_SUPPLY, decimals]), "QSWAP: decimals too large");
  }
});

test("constructor: every decimals value from 0 to 18 is accepted and stored exactly", async () => {
  for (let decimals = 0; decimals <= 18; decimals++) {
    const runtime = await staticDeploy([NAME, SYMBOL, WHOLE_SUPPLY, decimals]);
    assert.ok(String(runtime).length > 2, `decimals ${decimals} was rejected`);
  }
  // Stored value check on a real deployment with a non-default value.
  const { token: six } = await deployToken([NAME, SYMBOL, WHOLE_SUPPLY, 6]);
  assert.equal(Number(scalar(await six.decimals())), 6);
  assert.equal(BigInt(scalar(await six.totalSupply())), WHOLE_SUPPLY * 10n ** 6n);
});

test("constructor: rejects a supply already scaled by 10**decimals (L-3)", async () => {
  await expectRevert(staticDeploy([NAME, SYMBOL, WHOLE_SUPPLY * 10n ** 18n, DECIMALS]), "QSWAP: supply too large");
  await expectRevert(staticDeploy([NAME, SYMBOL, 10n ** 15n + 1n, DECIMALS]), "QSWAP: supply too large");
  await expectRevert(staticDeploy([NAME, SYMBOL, MaxUint256, DECIMALS]), "QSWAP: supply too large");
});

test("constructor: accepts the boundary values", async () => {
  for (const args of [
    [NAME, SYMBOL, 10n ** 15n, 18], // max supply, max decimals
    [NAME, SYMBOL, 1n, 0], // min supply, zero decimals
  ]) {
    const runtime = await staticDeploy(args);
    assert.ok(String(runtime).length > 2, `deploy with ${args.slice(2)} returned no code`);
  }
});

test("large values: a max-supply token (1e33 base units) transfers its whole supply", async () => {
  const max = 10n ** 15n * 10n ** 18n;
  const { token: big } = await deployToken([NAME, SYMBOL, 10n ** 15n, 18]);
  assert.equal(BigInt(scalar(await big.totalSupply())), max);
  const holder = `0x${"55".repeat(32)}`;
  const receipt = await send(big.transfer(holder, max, GAS));
  assert.equal(BigInt(parseEvents(receipt, big, "Transfer")[0].args[2]), max);
  assert.equal(BigInt(scalar(await big.balanceOf(holder))), max);
  assert.equal(BigInt(scalar(await big.balanceOf(wallet.address))), 0n);
  assert.equal(BigInt(scalar(await big.totalSupply())), max);
});

// ------------------------------------------------------------- return values

test("return values: transfer, approve, increase/decreaseAllowance and transferFrom return true", async () => {
  // Routers (e.g. Uniswap TransferHelper) require the ABI-encoded `true`.
  await expectReturnsTrue(token, "transfer", [spender.address, 1n]);
  await expectReturnsTrue(token, "transfer", [spender.address, 0n]);
  await expectReturnsTrue(token, "approve", [spender.address, 1n]);
  await expectReturnsTrue(token, "increaseAllowance", [spender.address, 1n]);
  await send(token.approve(spender.address, 10n, GAS));
  await expectReturnsTrue(token, "decreaseAllowance", [spender.address, 10n]);
  await expectReturnsTrue(token, "transferFrom", [wallet.address, spender.address, 10n], spender.address);
  await send(token.approve(spender.address, MaxUint256, GAS));
  await expectReturnsTrue(token, "transferFrom", [wallet.address, spender.address, 10n], spender.address);
  await send(token.approve(spender.address, 0n, GAS));
});

// ------------------------------------------------------------------ transfer

test("transfer: moves balance and emits Transfer", async () => {
  const before = await balance(wallet.address);
  const receipt = await send(token.transfer(spender.address, AMOUNT, GAS));
  const [event] = parseEvents(receipt, token, "Transfer");
  assert.equal(lower(event.args[0]), lower(wallet.address));
  assert.equal(lower(event.args[1]), lower(spender.address));
  assert.equal(BigInt(event.args[2]), AMOUNT);
  assert.equal(await balance(wallet.address), before - AMOUNT);
  assert.equal(await balance(spender.address), AMOUNT);
});

test("transfer: to a 32-byte address with non-zero high bytes is not truncated", async () => {
  const full = `0x${"11".repeat(12)}${"22".repeat(20)}`;
  const truncated = `0x${"00".repeat(12)}${"22".repeat(20)}`; // what a 20-byte build would credit
  const receipt = await send(token.transfer(full, 7n, GAS));
  const [event] = parseEvents(receipt, token, "Transfer");
  assert.equal(lower(event.args[1]), full);
  assert.equal(await balance(full), 7n);
  assert.equal(await balance(truncated), 0n);
});

test("transfer: to self keeps the balance and emits Transfer", async () => {
  const before = await balance(wallet.address);
  const receipt = await send(token.transfer(wallet.address, AMOUNT, GAS));
  assert.equal(parseEvents(receipt, token, "Transfer").length, 1);
  assert.equal(await balance(wallet.address), before);
});

test("transfer: zero amount succeeds", async () => {
  const before = await balance(wallet.address);
  await send(token.transfer(spender.address, 0n, GAS));
  assert.equal(await balance(wallet.address), before);
});

test("transfer: reverts on insufficient balance", async () => {
  const held = await balance(spender.address);
  await expectRevert(
    staticCall(token, "transfer", [wallet.address, held + 1n], spender.address),
    "QSWAP: insufficient balance"
  );
});

test("transfer: reverts to the zero address", async () => {
  await expectRevert(staticCall(token, "transfer", [ZERO_ADDRESS, 1n]), "QSWAP: transfer to zero address");
});

test("transfer: reverts to the token contract itself (L-5)", async () => {
  await expectRevert(staticCall(token, "transfer", [token.target, 1n]), "QSWAP: transfer to token contract");
});

// ----------------------------------------------------------------- allowance

test("approve: sets allowance and emits Approval", async () => {
  const receipt = await send(token.approve(spender.address, AMOUNT, GAS));
  const [event] = parseEvents(receipt, token, "Approval");
  assert.equal(lower(event.args[0]), lower(wallet.address));
  assert.equal(lower(event.args[1]), lower(spender.address));
  assert.equal(BigInt(event.args[2]), AMOUNT);
  assert.equal(await allowance(wallet.address, spender.address), AMOUNT);
});

test("approve: reverts for the zero-address spender", async () => {
  await expectRevert(staticCall(token, "approve", [ZERO_ADDRESS, 1n]), "QSWAP: approve to zero address");
});

test("increaseAllowance / decreaseAllowance: adjust and emit Approval", async () => {
  await send(token.approve(spender.address, 100n, GAS));
  let receipt = await send(token.increaseAllowance(spender.address, 50n, GAS));
  assert.equal(BigInt(parseEvents(receipt, token, "Approval")[0].args[2]), 150n);
  assert.equal(await allowance(wallet.address, spender.address), 150n);

  receipt = await send(token.decreaseAllowance(spender.address, 30n, GAS));
  assert.equal(BigInt(parseEvents(receipt, token, "Approval")[0].args[2]), 120n);
  assert.equal(await allowance(wallet.address, spender.address), 120n);
});

test("decreaseAllowance: reverts below zero", async () => {
  await send(token.approve(spender.address, 120n, GAS));
  await expectRevert(
    staticCall(token, "decreaseAllowance", [spender.address, 121n]),
    "QSWAP: decreased allowance below zero"
  );
});

test("increaseAllowance: reverts on overflow", async () => {
  await send(token.approve(spender.address, MaxUint256, GAS));
  await expectRevert(staticCall(token, "increaseAllowance", [spender.address, 1n]), "QSWAP: allowance overflow");
});

// -------------------------------------------------------------- transferFrom

test("transferFrom: spends a limited allowance and emits Approval with the remainder (L-4)", async () => {
  const recipient = `0x${"33".repeat(32)}`;
  await send(token.approve(spender.address, 100n, GAS));
  const receipt = await send(token.connect(spender).transferFrom(wallet.address, recipient, 40n, GAS));

  const [transfer] = parseEvents(receipt, token, "Transfer");
  assert.equal(lower(transfer.args[0]), lower(wallet.address));
  assert.equal(lower(transfer.args[1]), recipient);
  assert.equal(BigInt(transfer.args[2]), 40n);

  const [approval] = parseEvents(receipt, token, "Approval");
  assert.ok(approval, "Approval event missing after allowance decrease");
  assert.equal(lower(approval.args[0]), lower(wallet.address));
  assert.equal(lower(approval.args[1]), lower(spender.address));
  assert.equal(BigInt(approval.args[2]), 60n);

  assert.equal(await allowance(wallet.address, spender.address), 60n);
  assert.equal(await balance(recipient), 40n);
});

test("transferFrom: reverts on insufficient allowance", async () => {
  await send(token.approve(spender.address, 60n, GAS));
  await expectRevert(
    staticCall(token, "transferFrom", [wallet.address, spender.address, 61n], spender.address),
    "QSWAP: insufficient allowance"
  );
});

test("transferFrom: unlimited allowance is not decreased and emits no Approval", async () => {
  await send(token.approve(spender.address, MaxUint256, GAS));
  const receipt = await send(token.connect(spender).transferFrom(wallet.address, spender.address, 5n, GAS));
  assert.equal(parseEvents(receipt, token, "Transfer").length, 1);
  assert.equal(parseEvents(receipt, token, "Approval").length, 0);
  assert.equal(await allowance(wallet.address, spender.address), MaxUint256);
});

test("transferFrom: reverts to the token contract itself (L-5)", async () => {
  await expectRevert(
    staticCall(token, "transferFrom", [wallet.address, token.target, 1n], spender.address),
    "QSWAP: transfer to token contract"
  );
});

test("transferFrom: reverts on insufficient balance even with unlimited allowance", async () => {
  await send(token.approve(spender.address, MaxUint256, GAS));
  const held = await balance(wallet.address);
  await expectRevert(
    staticCall(token, "transferFrom", [wallet.address, spender.address, held + 1n], spender.address),
    "QSWAP: insufficient balance"
  );
});

test("transferFrom: spending exactly the allowance leaves 0 and emits Approval(..., 0)", async () => {
  await send(token.approve(spender.address, 40n, GAS));
  const receipt = await send(token.connect(spender).transferFrom(wallet.address, spender.address, 40n, GAS));
  const [approval] = parseEvents(receipt, token, "Approval");
  assert.ok(approval, "Approval event missing");
  assert.equal(BigInt(approval.args[2]), 0n);
  assert.equal(await allowance(wallet.address, spender.address), 0n);
});

test("transferFrom: emits Approval before Transfer, each exactly once", async () => {
  await send(token.approve(spender.address, 30n, GAS));
  const receipt = await send(token.connect(spender).transferFrom(wallet.address, spender.address, 10n, GAS));
  assert.deepEqual(
    decodeLogs(receipt, token).map((event) => event.name),
    ["Approval", "Transfer"]
  );
});

test("transferFrom: from == to keeps the balance but still spends the allowance", async () => {
  await send(token.approve(spender.address, 50n, GAS));
  const before = await balance(wallet.address);
  const receipt = await send(token.connect(spender).transferFrom(wallet.address, wallet.address, 20n, GAS));
  const [transfer] = parseEvents(receipt, token, "Transfer");
  assert.equal(lower(transfer.args[0]), lower(wallet.address));
  assert.equal(lower(transfer.args[1]), lower(wallet.address));
  assert.equal(await balance(wallet.address), before);
  assert.equal(await allowance(wallet.address, spender.address), 30n);
});

// ----------------------------------------------------------------- invariant

test("invariant: totalSupply never changes", async () => {
  assert.equal(BigInt(scalar(await token.totalSupply())), SUPPLY);
});
