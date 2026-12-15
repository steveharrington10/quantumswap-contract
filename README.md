# QuantumSwap Contracts (`quantumswap-contract`)

Core smart contracts and on-chain governance modules for **QuantumSwap**, the first quantum-resistant decentralized exchange (DEX) built on the **QuantumCoin (Q)** Layer 1 blockchain.

## Overview

QuantumSwap provides decentralized token swaps, automated liquidity provision, and trustless token launches secured by QuantumCoin's post-quantum cryptography. The protocol combines an immutable Automated Market Maker (AMM) core with modular launch infrastructure and decentralized governance.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## QuantumSwapToken

`contracts/QuantumSwapToken.sol` is a fixed-supply ERC-20 token. The whole supply is minted to the deployer, and there is no owner, mint, burn or pause.

The constructor takes `(name, symbol, wholeSupply, decimals)`:
- `wholeSupply` is in **whole tokens**, from 1 to 1e15. Do not pass a value that's already multiplied by 10^decimals.
- `decimals` must be 18 or less.

### Compile

```bash
npm install
npm run compile
```

This compiles with [`@quantumcoin/solc`](https://www.npmjs.com/package/@quantumcoin/solc), QuantumCoin's 32-byte-address fork of solc 0.7.6, pinned to an exact version. The settings are: optimizer on, runs 999999, metadata hash off.

The build fails if the compiler reports a warning, or if the bytecode contains a 20-byte address mask. That mask means the contract was built with upstream solc, which would silently truncate QuantumCoin addresses.

The artifacts and a manifest go in `build/`. The manifest records the compiler, the settings and the hashes; use the same settings when you verify the source on the explorer.

### Test

```bash
npm test
```

This runs the compile checks, then starts a local QuantumCoin devnet (`scripts/devnet.js`, RPC `http://127.0.0.1:18545`), then runs `test/token.test.js` against it. The devnet tests cover:
- the constructor limits
- transfers, including to a 32-byte address with non-zero high bytes
- approvals, the allowance helpers and `transferFrom`
- the revert reasons
- the events

It then runs `test/negative.test.js`, which covers what must fail:
- withdrawals without approval: no approval, someone else's approval, a revoked, used-up or exceeded allowance, an allowance larger than the balance, the owner spending their own tokens without approving themselves
- transfers beyond the balance, of the whole balance followed by one more unit, and to forbidden recipients even with amount 0
- the allowance functions at their limits, and the rule that approvals only ever change the caller's own allowances
- unknown functions, native coin sent to the token, truncated calldata, and a constructor sent with coin

Three of these send a real transaction and check that it reverts on-chain and leaves balances, allowances and events unchanged. The suite ends by checking that the balances still add up to the total supply.

To run only the checks that don't need a node: `npm run test:compile`.

### Deploy

```bash
# Dry run: prints the plan, the predicted address and a gas estimate. Sends nothing.
QC_RPC_URL=https://public.rpc.quantumcoinapi.com QC_KEYSTORE=/path/to/wallet.json \
TOKEN_NAME="QuantumSwap" TOKEN_SYMBOL=QSWAP TOKEN_SUPPLY=1000000000 TOKEN_DECIMALS=18 \
npm run deploy

# Deploy (same variables)
npm run deploy -- --broadcast
```

The password is prompted for, unless `QC_KEY_PASSWORD` is set.

Mainnet and the devnet share chain id 123123, so for any RPC that isn't localhost the script asks you to type the token symbol before it sends.

After deploying, the script checks:
- the on-chain runtime bytecode matches the build byte-for-byte
- name, symbol, decimals and total supply
- the deployer holds the entire supply
- exactly one mint event was emitted

It writes a record to `deployments/<chainId>-<address>.json`. Devnet runs go to `deployments/devnet/` instead, which git ignores.

The deployer receives the whole supply, so deploy from a secure account, ideally a multisig.
