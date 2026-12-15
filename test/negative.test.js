// Negative and edge-case tests for QuantumSwapToken on a live QuantumCoin devnet.
// Start the devnet first: `npm run devnet` (npm test does this automatically).
//
// Actors:
//   owner   - deployer, holds most of the supply
//   alice   - holds a small balance
//   bob     - a spender that owner/alice approve in some tests
//   mallory - an attacker with no balance and no approvals
//
// Most reverts are checked with eth_call (exact revert reason, no block needed).
// A few are broadcast for real to prove the transaction reverts ON-CHAIN and
// leaves balances, allowances and events untouched.
const { test, before } = require("node:test");
const {
  assert,
  getContext,
  deployToken,
  send,
  staticCall,
  staticDeploy,
  rawCall,
  expectRevert,
  expectBareRevert,
  sendExpectOnChainRevert,
  newFundedWallet,
  scalar,
  MaxUint256,
  ZERO_ADDRESS,
} = require("./helpers");

const WHOLE_SUPPLY = 1_000_000n;
const DECIMALS = 18;
const SUPPLY = WHOLE_SUPPLY * 10n ** 18n;
const ALICE_START = 1_000n;
const GAS = { gasLimit: 200_000n };

const R = {
  allowance: "QSWAP: insufficient allowance",
  balance: "QSWAP: insufficient balance",
  toZero: "QSWAP: transfer to zero address",
  toToken: "QSWAP: transfer to token contract",
  approveTo: "QSWAP: approve to zero address",
  fromZero: "QSWAP: transfer from zero address",
  below: "QSWAP: decreased allowance below zero",
  overflow: "QSWAP: allowance overflow",
};

let owner;
let alice;
let bob;
let mallory;
let token;
// Every address that can ever hold tokens in this file, for the supply invariant.
const holders = new Set();

const bal = async (address) => BigInt(scalar(await token.balanceOf(address)));
const allow = async (from, spender) => BigInt(scalar(await token.allowance(from, spender)));
const as = (signer) => token.connect(signer);

/** Snapshot of the balances and allowances an attack could touch. */
async function snapshot() {
  return {
    owner: await bal(owner.address),
    alice: await bal(alice.address),
    bob: await bal(bob.address),
    mallory: await bal(mallory.address),
    ownerToBob: await allow(owner.address, bob.address),
    ownerToMallory: await allow(owner.address, mallory.address),
    aliceToBob: await allow(alice.address, bob.address),
    supply: BigInt(scalar(await token.totalSupply())),
  };
}

before(async () => {
  ({ wallet: owner } = await getContext());
  alice = await newFundedWallet();
  bob = await newFundedWallet();
  mallory = await newFundedWallet();
  ({ token } = await deployToken(["QuantumSwap", "QSWAP", WHOLE_SUPPLY, DECIMALS]));
  await send(token.transfer(alice.address, ALICE_START, GAS));
  for (const a of [owner, alice, bob, mallory]) holders.add(a.address.toLowerCase());
});

// ======================================================= unapproved withdrawal

test("transferFrom: spender with no approval at all cannot withdraw", async () => {
  assert.equal(await allow(owner.address, mallory.address), 0n);
  await expectRevert(staticCall(token, "transferFrom", [owner.address, mallory.address, 1n], mallory.address), R.allowance);
  await expectRevert(
    staticCall(token, "transferFrom", [owner.address, mallory.address, SUPPLY], mallory.address),
    R.allowance
  );
});

test("transferFrom: unapproved withdrawal broadcast on-chain reverts and changes nothing", async () => {
  const before = await snapshot();
  const data = token.interface.encodeFunctionData("transferFrom", [owner.address, mallory.address, 1n]);
  await sendExpectOnChainRevert(() => mallory.sendTransaction({ to: token.target, data, ...GAS }));
  assert.deepEqual(await snapshot(), before);
});

test("transferFrom: an approval to bob cannot be used by mallory", async () => {
  await send(token.approve(bob.address, 100n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [owner.address, mallory.address, 1n], mallory.address), R.allowance);
  // ...nor can mallory route the funds to bob or anyone else.
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 1n], mallory.address), R.allowance);
});

test("transferFrom: bob's approval from owner does not let bob pull from alice", async () => {
  assert.equal(await allow(alice.address, bob.address), 0n);
  await expectRevert(staticCall(token, "transferFrom", [alice.address, bob.address, 1n], bob.address), R.allowance);
});

test("transferFrom: the spender cannot pull from an owner who approved someone else", async () => {
  // bob is approved by owner; mallory tries to use bob's approval by naming bob as `from`.
  await expectRevert(staticCall(token, "transferFrom", [bob.address, mallory.address, 1n], mallory.address), R.allowance);
});

test("transferFrom: the owner cannot use transferFrom on their own tokens without self-approval", async () => {
  assert.equal(await allow(owner.address, owner.address), 0n);
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 1n], owner.address), R.allowance);
});

test("transferFrom: one unit more than the allowance reverts", async () => {
  await send(token.approve(bob.address, 100n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 101n], bob.address), R.allowance);
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, MaxUint256], bob.address), R.allowance);
});

test("transferFrom: an allowance cannot be spent twice", async () => {
  await send(token.approve(bob.address, 100n, GAS));
  await send(as(bob).transferFrom(owner.address, bob.address, 100n, GAS)); // spend it all
  holders.add(bob.address.toLowerCase());
  assert.equal(await allow(owner.address, bob.address), 0n);
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 1n], bob.address), R.allowance);
});

test("transferFrom: a revoked approval (approve 0) cannot be used", async () => {
  await send(token.approve(bob.address, 100n, GAS));
  await send(token.approve(bob.address, 0n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 1n], bob.address), R.allowance);
});

test("transferFrom: an allowance reduced to zero by decreaseAllowance cannot be used", async () => {
  await send(token.approve(bob.address, 50n, GAS));
  await send(token.decreaseAllowance(bob.address, 50n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [owner.address, bob.address, 1n], bob.address), R.allowance);
});

test("transferFrom: an allowance larger than the balance cannot overdraw the owner", async () => {
  const held = await bal(alice.address);
  await send(as(alice).approve(bob.address, held + 1_000n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [alice.address, bob.address, held + 1n], bob.address), R.balance);
  // Unlimited allowance does not help either.
  await send(as(alice).approve(bob.address, MaxUint256, GAS));
  await expectRevert(staticCall(token, "transferFrom", [alice.address, bob.address, held + 1n], bob.address), R.balance);
  await send(as(alice).approve(bob.address, 0n, GAS));
});

test("transferFrom: over-balance withdrawal broadcast on-chain reverts and keeps the allowance", async () => {
  await send(as(alice).approve(bob.address, ALICE_START * 10n, GAS));
  const before = await snapshot();
  const data = token.interface.encodeFunctionData("transferFrom", [alice.address, bob.address, before.alice + 1n]);
  await sendExpectOnChainRevert(() => bob.sendTransaction({ to: token.target, data, ...GAS }));
  assert.deepEqual(await snapshot(), before, "allowance or balances changed by a reverted transferFrom");
  await send(as(alice).approve(bob.address, 0n, GAS));
});

test("transferFrom: approved spender still cannot send to the zero address or the token contract", async () => {
  await send(token.approve(bob.address, 100n, GAS));
  await expectRevert(staticCall(token, "transferFrom", [owner.address, ZERO_ADDRESS, 1n], bob.address), R.toZero);
  await expectRevert(staticCall(token, "transferFrom", [owner.address, token.target, 1n], bob.address), R.toToken);
  assert.equal(await allow(owner.address, bob.address), 100n, "a failed transferFrom must not consume allowance");
});

test("transferFrom: from the zero address reverts with an accurate reason (I-6)", async () => {
  // Checked before the allowance, so every amount reports the real cause.
  await expectRevert(staticCall(token, "transferFrom", [ZERO_ADDRESS, bob.address, 1n], bob.address), R.fromZero);
  await expectRevert(staticCall(token, "transferFrom", [ZERO_ADDRESS, bob.address, 0n], bob.address), R.fromZero);
  await expectRevert(staticCall(token, "transferFrom", [ZERO_ADDRESS, bob.address, MaxUint256], bob.address), R.fromZero);
});

// ===================================================================== transfer

test("transfer: an account with no tokens cannot send any", async () => {
  assert.equal(await bal(mallory.address), 0n);
  await expectRevert(staticCall(token, "transfer", [mallory.address, 1n], mallory.address), R.balance);
  await expectRevert(staticCall(token, "transfer", [owner.address, MaxUint256], mallory.address), R.balance);
});

test("transfer: one unit more than the balance reverts", async () => {
  const held = await bal(alice.address);
  await expectRevert(staticCall(token, "transfer", [bob.address, held + 1n], alice.address), R.balance);
  await expectRevert(staticCall(token, "transfer", [bob.address, SUPPLY + 1n], owner.address), R.balance);
});

test("transfer: self-transfer above the balance reverts", async () => {
  const held = await bal(alice.address);
  await expectRevert(staticCall(token, "transfer", [alice.address, held + 1n], alice.address), R.balance);
});

test("transfer: sending the whole balance works, then nothing more can be sent", async () => {
  const held = await bal(alice.address);
  await send(as(alice).transfer(owner.address, held, GAS));
  assert.equal(await bal(alice.address), 0n);
  await expectRevert(staticCall(token, "transfer", [owner.address, 1n], alice.address), R.balance);
});

test("transfer: zero-amount transfers to forbidden recipients still revert", async () => {
  await expectRevert(staticCall(token, "transfer", [ZERO_ADDRESS, 0n]), R.toZero);
  await expectRevert(staticCall(token, "transfer", [token.target, 0n]), R.toToken);
});

test("transfer: insufficient-balance transfer broadcast on-chain reverts and changes nothing", async () => {
  const before = await snapshot();
  const data = token.interface.encodeFunctionData("transfer", [mallory.address, 1n]);
  await sendExpectOnChainRevert(() => mallory.sendTransaction({ to: token.target, data, ...GAS }));
  assert.deepEqual(await snapshot(), before);
});

// =================================================================== approvals

test("approve / increaseAllowance / decreaseAllowance: zero-address spender is rejected", async () => {
  await expectRevert(staticCall(token, "approve", [ZERO_ADDRESS, 0n]), R.approveTo);
  await expectRevert(staticCall(token, "approve", [ZERO_ADDRESS, MaxUint256]), R.approveTo);
  await expectRevert(staticCall(token, "increaseAllowance", [ZERO_ADDRESS, 1n]), R.approveTo);
  await expectRevert(staticCall(token, "decreaseAllowance", [ZERO_ADDRESS, 0n]), R.approveTo);
});

test("decreaseAllowance: cannot go below zero", async () => {
  assert.equal(await allow(owner.address, mallory.address), 0n);
  await expectRevert(staticCall(token, "decreaseAllowance", [mallory.address, 1n]), R.below);
  await expectRevert(staticCall(token, "decreaseAllowance", [mallory.address, MaxUint256]), R.below);
  await send(token.approve(mallory.address, 10n, GAS));
  await expectRevert(staticCall(token, "decreaseAllowance", [mallory.address, 11n]), R.below);
  await send(token.approve(mallory.address, 0n, GAS));
});

test("increaseAllowance: overflow just below the maximum reverts", async () => {
  await send(token.approve(mallory.address, MaxUint256 - 5n, GAS));
  await expectRevert(staticCall(token, "increaseAllowance", [mallory.address, 6n]), R.overflow);
  await expectRevert(staticCall(token, "increaseAllowance", [mallory.address, MaxUint256]), R.overflow);
  await send(token.approve(mallory.address, 0n, GAS));
});

test("approvals only change the caller's own allowances", async () => {
  // Set up this test's own starting state (no reliance on earlier tests).
  await send(token.approve(bob.address, 100n, GAS));
  await send(token.approve(mallory.address, 0n, GAS));
  // mallory calling approve/increaseAllowance creates allowances FROM mallory, never from owner.
  await send(as(mallory).approve(mallory.address, MaxUint256, GAS));
  assert.equal(await allow(owner.address, mallory.address), 0n);
  await send(as(mallory).increaseAllowance(bob.address, 5n, GAS));
  assert.equal(await allow(owner.address, bob.address), 100n, "owner->bob allowance must be untouched");
  // A self-allowance does not create tokens: mallory still holds none.
  await expectRevert(staticCall(token, "transferFrom", [mallory.address, mallory.address, 1n], mallory.address), R.balance);
});

// ====================================================== calldata and native coin

// Each test below pairs the failing call with a positive control that differs in
// exactly one respect, so the revert is attributable to that difference (and
// expectBareRevert rejects network/client errors, so nothing passes vacuously).

test("unknown function selector reverts (no fallback)", async () => {
  await expectBareRevert(rawCall({ to: token.target, data: "0xdeadbeef" }), "unknown selector");
  // Control: a known selector on the same contract succeeds.
  const nameData = token.interface.encodeFunctionData("name", []);
  assert.ok(String(await rawCall({ to: token.target, data: nameData })).length > 2);
});

test("plain native-coin payment to the token reverts (no receive function)", async () => {
  await expectBareRevert(rawCall({ to: token.target, data: "0x", value: 1n }), "plain payment");
  // Control: the same value transfer to an ordinary account succeeds.
  await rawCall({ to: `0x${"44".repeat(32)}`, data: "0x", value: 1n });
});

test("non-payable functions reject native coin", async () => {
  for (const [method, args] of [
    ["transfer", [bob.address, 1n]],
    ["approve", [bob.address, 1n]],
  ]) {
    const data = token.interface.encodeFunctionData(method, args);
    await expectBareRevert(rawCall({ to: token.target, data, value: 1n }), `${method} with value`);
    // Control: identical calldata without value succeeds.
    await rawCall({ to: token.target, data, value: 0n });
  }
});

test("truncated calldata reverts", async () => {
  const full = token.interface.encodeFunctionData("transfer", [bob.address, 1n]);
  await expectBareRevert(rawCall({ to: token.target, data: full.slice(0, 10 + 64) }), "transfer missing amount");
  await expectBareRevert(rawCall({ to: token.target, data: full.slice(0, 10) }), "transfer with no arguments");
  // Control: the full calldata succeeds, so the failures above are due to truncation.
  await rawCall({ to: token.target, data: full });
});

test("constructor rejects native coin (non-payable)", async () => {
  const args = ["QuantumSwap", "QSWAP", WHOLE_SUPPLY, DECIMALS];
  await expectBareRevert(staticDeploy(args, 1n), "deploy with value");
  // Control: the same deployment without value succeeds.
  assert.ok(String(await staticDeploy(args, 0n)).length > 2);
});

test("constructor rejects zero supply even with zero decimals", async () => {
  await expectRevert(staticDeploy(["QuantumSwap", "QSWAP", 0n, 0]), "QSWAP: zero supply");
});

// =================================================================== invariant

test("invariant: total supply unchanged and fully accounted for by holders", async () => {
  // Recipients used by the positive tests in this file are all in `holders`.
  let sum = 0n;
  for (const address of holders) sum += await bal(address);
  const supply = BigInt(scalar(await token.totalSupply()));
  assert.equal(supply, SUPPLY);
  assert.equal(sum, SUPPLY, "sum of balances must equal totalSupply");
  assert.equal(await bal(mallory.address), 0n, "the attacker never obtained tokens");
});
