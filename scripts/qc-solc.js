// Wrapper around @quantumcoin/solc: the solc-js build of QuantumCoin's
// 32-byte-address Solidity 0.7.6 fork. Do NOT compile with upstream solc:
// it produces 20-byte address masks that silently truncate QuantumCoin addresses.
//
// Settings match the other QuantumSwap production builds (see v2-core):
// optimizer enabled, runs 999999, no metadata hash. Use exactly these settings
// when verifying the source on the QuantumCoin explorer.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const solc = require("@quantumcoin/solc");

const ROOT = path.resolve(__dirname, "..");
const TOKEN_SOURCE = path.join(ROOT, "contracts", "QuantumSwapToken.sol");
const TOKEN_NAME = "QuantumSwapToken";

const SETTINGS = {
  optimizer: { enabled: true, runs: 999999 },
  metadata: { bytecodeHash: "none" },
};

// Opcode sequences that upstream solc emits to clean 20-byte addresses:
//   PUSH1 1, PUSH1 1, PUSH1 0xa0, SHL, SUB         => (1 << 160) - 1 (unoptimized, EVM with shifts)
//   PUSH1 1, PUSH1 0xa0, PUSH1 2, EXP, SUB         => (1 << 160) - 1 (pre-Constantinople EVM targets)
//   PUSH20 0xff..ff                                 => 20-byte mask constant (optimizer)
//   PUSH32 0x000000000000000000000000ff..ff         => same mask as a full 32-byte constant
// A correct QuantumCoin build must contain none of them. This is an early warning,
// not a proof: the compiler-version test and the 32-byte devnet transfer test are
// the stronger evidence.
const ADDRESS_MASK_PATTERNS = [
  "6001600160a01b03",
  "600160a060020a03",
  `73${"ff".repeat(20)}`,
  `7f${"00".repeat(12)}${"ff".repeat(20)}`,
];

function compile(sourcePath = TOKEN_SOURCE) {
  const sourceName = path.relative(ROOT, sourcePath).split(path.sep).join("/");
  const input = {
    language: "Solidity",
    sources: { [sourceName]: { content: fs.readFileSync(sourcePath, "utf8") } },
    settings: {
      ...SETTINGS,
      outputSelection: {
        "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const diagnostics = output.errors || [];
  const errors = diagnostics.filter((e) => e.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.formattedMessage || e.message).join("\n"));
  }
  return { output, sourceName, warnings: diagnostics.filter((e) => e.severity !== "error") };
}

/** Compiles the token and returns { abi, bytecode, deployedBytecode } (0x-prefixed). */
function compileToken() {
  const { output, sourceName, warnings } = compile();
  const contract = output.contracts[sourceName][TOKEN_NAME];
  if (!contract) throw new Error(`solc output missing ${TOKEN_NAME}`);
  return {
    abi: contract.abi,
    bytecode: `0x${contract.evm.bytecode.object}`,
    deployedBytecode: `0x${contract.evm.deployedBytecode.object}`,
    warnings,
  };
}

/** Returns the 20-byte address mask patterns found in the bytecode (should be empty). */
function findAddressMasks(bytecodeHex) {
  const code = bytecodeHex.replace(/^0x/, "").toLowerCase();
  return ADDRESS_MASK_PATTERNS.filter((pattern) => code.includes(pattern));
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function compilerVersion() {
  return solc.version();
}

function compilerPackage() {
  const pkg = require("@quantumcoin/solc/package.json");
  return { name: pkg.name, version: pkg.version, solidityRelease: pkg.solidityRelease };
}

module.exports = {
  ROOT,
  TOKEN_SOURCE,
  TOKEN_NAME,
  SETTINGS,
  compileToken,
  findAddressMasks,
  sha256,
  compilerVersion,
  compilerPackage,
};
