// Compilation checks. These need no devnet.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const qcSolc = require("../scripts/qc-solc");

const artifact = qcSolc.compileToken();

test("compiles with QuantumCoin's solc 0.7.6 fork", () => {
  const version = qcSolc.compilerVersion();
  assert.match(version, /^0\.7\.6\+commit\.[0-9a-f]+\.mod\./, `unexpected compiler ${version}`);
  // Upstream solc 0.7.6 is commit 7338295f; QuantumCoin's fork must differ.
  assert.ok(!version.includes("7338295f"), "compiled with upstream solc, not the QuantumCoin fork");
});

test("no compiler errors or warnings", () => {
  assert.deepEqual(
    artifact.warnings.map((w) => w.formattedMessage || w.message),
    []
  );
});

test("bytecode has no 20-byte address masks (32-byte address build)", () => {
  assert.deepEqual(qcSolc.findAddressMasks(artifact.bytecode), [], "creation bytecode");
  assert.deepEqual(qcSolc.findAddressMasks(artifact.deployedBytecode), [], "runtime bytecode");
});

test("address-mask detector recognises upstream (20-byte) patterns", () => {
  assert.deepEqual(qcSolc.findAddressMasks(`0x6001600160a01b03`), ["6001600160a01b03"]);
  assert.deepEqual(qcSolc.findAddressMasks(`0x600160a060020a03`), ["600160a060020a03"]);
  assert.deepEqual(qcSolc.findAddressMasks(`0x73${"ff".repeat(20)}16`), [`73${"ff".repeat(20)}`]);
  const push32Mask = `7f${"00".repeat(12)}${"ff".repeat(20)}`;
  assert.deepEqual(qcSolc.findAddressMasks(`0x${push32Mask}16`), [push32Mask]);
  // A full 32-byte all-ones constant (e.g. type(uint256).max) is NOT an address mask.
  assert.deepEqual(qcSolc.findAddressMasks(`0x7f${"ff".repeat(32)}`), []);
});

test("ABI exposes the ERC-20 interface plus allowance helpers", () => {
  const functions = artifact.abi.filter((e) => e.type === "function").map((e) => e.name).sort();
  assert.deepEqual(functions, [
    "allowance",
    "approve",
    "balanceOf",
    "decimals",
    "decreaseAllowance",
    "increaseAllowance",
    "name",
    "symbol",
    "totalSupply",
    "transfer",
    "transferFrom",
  ]);
  const decimals = artifact.abi.find((e) => e.name === "decimals");
  assert.equal(decimals.outputs[0].type, "uint8");
  // decimals_ is uint256 on purpose so out-of-range values revert instead of being truncated.
  const ctor = artifact.abi.find((e) => e.type === "constructor");
  assert.deepEqual(ctor.inputs.map((i) => i.type), ["string", "string", "uint256", "uint256"]);
  const events = artifact.abi.filter((e) => e.type === "event").map((e) => e.name).sort();
  assert.deepEqual(events, ["Approval", "Transfer"]);
});
