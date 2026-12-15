#!/usr/bin/env node
// Compiles QuantumSwapToken with QuantumCoin's solc and writes:
//   build/QuantumSwapToken.abi / .bin / .bin-runtime
//   build/QuantumSwapToken.manifest.json  (compiler, settings, hashes: keep for explorer verification)
//
// Fails if the compiler reports any error or warning, or if the bytecode
// contains a 20-byte address mask (i.e. it was not built for 32-byte addresses).

const fs = require("node:fs");
const path = require("node:path");
const qcSolc = require("./qc-solc");

function main() {
  const artifact = qcSolc.compileToken();

  if (artifact.warnings.length > 0) {
    throw new Error(
      `compiler warnings:\n${artifact.warnings.map((w) => w.formattedMessage || w.message).join("\n")}`
    );
  }

  for (const [label, code] of [
    ["creation", artifact.bytecode],
    ["runtime", artifact.deployedBytecode],
  ]) {
    const masks = qcSolc.findAddressMasks(code);
    if (masks.length > 0) {
      throw new Error(
        `${label} bytecode contains 20-byte address masks (${masks.join(", ")}): ` +
          "it was not compiled for QuantumCoin's 32-byte addresses"
      );
    }
  }

  const outDir = path.join(qcSolc.ROOT, "build");
  fs.mkdirSync(outDir, { recursive: true });
  const name = qcSolc.TOKEN_NAME;
  const bin = artifact.bytecode.slice(2);
  const binRuntime = artifact.deployedBytecode.slice(2);
  fs.writeFileSync(path.join(outDir, `${name}.abi`), JSON.stringify(artifact.abi, null, 2));
  fs.writeFileSync(path.join(outDir, `${name}.bin`), bin);
  fs.writeFileSync(path.join(outDir, `${name}.bin-runtime`), binRuntime);

  const manifest = {
    contract: name,
    source: path.relative(qcSolc.ROOT, qcSolc.TOKEN_SOURCE).split(path.sep).join("/"),
    sourceSha256: qcSolc.sha256(fs.readFileSync(qcSolc.TOKEN_SOURCE)),
    compiler: { ...qcSolc.compilerPackage(), reportedVersion: qcSolc.compilerVersion() },
    settings: qcSolc.SETTINGS,
    binSha256: qcSolc.sha256(bin),
    binRuntimeSha256: qcSolc.sha256(binRuntime),
    addressMaskCheck: "passed (no 20-byte address masks)",
  };
  fs.writeFileSync(path.join(outDir, `${name}.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`${name} compiled OK with ${manifest.compiler.reportedVersion}`);
  console.log(`  settings: optimizer runs ${qcSolc.SETTINGS.optimizer.runs}, metadata hash none`);
  console.log(`  no 20-byte address masks; artifacts in ${outDir}`);
}

try {
  main();
} catch (error) {
  console.error(`compile failed: ${error.message}`);
  process.exitCode = 1;
}
