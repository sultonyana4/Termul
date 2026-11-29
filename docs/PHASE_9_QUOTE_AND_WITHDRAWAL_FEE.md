# Circle quote previews and the Arc withdrawal router

## Local acceptance

Run from the repository root with port 5173 free and Google Chrome installed. These browser fixtures run on loopback with isolated profiles, fake wallets, and mocked provider calls. Foundry creates the router artifact locally for the withdrawal fixture.

```bash
(cd contracts && forge test --offline --match-contract TermulWithdrawalRouterTest)

PWDEBUG=1 TERMUL_CIRCLE_BROWSER_QUOTE_ONLY=1 TERMUL_CIRCLE_QUOTE_MANUAL=1 \
  TERMUL_CHROMIUM="$(command -v google-chrome)" npm run test:circle:browser

PWDEBUG=1 TERMUL_CIRCLE_BROWSER_WITHDRAWAL_ONLY=1 TERMUL_CIRCLE_BROWSER_WITHDRAWAL_FEE=1 \
  TERMUL_WITHDRAWALS_MANUAL=circle TERMUL_CHROMIUM="$(command -v google-chrome)" npm run test:circle:browser
```

1. The quote fixture pauses on a restored Circle account with a stablecoin estimate. Edit the amount and reverse the direction. Check output, minimum, rate, and fees. Open Any Token, then reverse USDC and cirBTC to check eight-decimal input and six-decimal output. No signing dialog should appear while previewing. This fixture tests previews. The focused Circle swap regression fixture exercises the independent authoritative review and mocked execution.
2. The withdrawal fixture pauses on a prefilled exchange draft. Review 0.100001 USDC gross, 0.000100 USDC Termul fee, 0.099901 USDC net, and the separate network estimate and cap. Check MAX if desired, then restore 0.100001 and confirm the exchange accepts the resulting deposit.
3. Confirm the mock wallet prompt appears only after selecting Authorize withdrawal. Use the mock approval, then Check status. Check the split and Arc status in history. When testing manually, the first mocked receipt check returns pending and a subsequent check can confirm.
4. Quit the fixture and repeat the withdrawal command with `TERMUL_WITHDRAWALS_MANUAL=web3`. Omit `TERMUL_CIRCLE_BROWSER_WITHDRAWAL_FEE` to inspect the original direct, zero-fee path.

## Configuration and release gate

Quote previews share the existing hosted Circle Arc swap flags, including `TERMUL_CIRCLE_ARC_SWAP` for stablecoins and `TERMUL_CIRCLE_ARC_ANY_TOKEN` for Any Token. No new quote setting is required. For an existing configured local Circle environment, the corresponding startup command is:

```bash
TERMUL_RELEASE_FEE_BPS=10 TERMUL_RELEASE_FEE_VERSION=1 npm run dev:circle -- --managed --arc-swap --arc-any-token
```

Use the mock commands above to test authorizations without live provider challenges.

| Server setting | Expected value |
| --- | --- |
| `TERMUL_WITHDRAWALS` | Existing setting, `enabled` for withdrawal access |
| `TERMUL_WITHDRAWAL_FEE` | Unset or `disabled` for the existing zero-fee path. Use `enabled` only after the release gates below |
| `TERMUL_WITHDRAWAL_ROUTER_ADDRESS` | Actual reviewed Arc Mainnet deployment address |
| `TERMUL_WITHDRAWAL_FEE_CEX_VERIFIED` | `confirmed` only after the operator verifies exchange compatibility |

The fee option requires chain ID 5042 and an exact match to the router runtime keccak256 pinned in `server/withdrawals/arc.js`. The API uses persisted execution terms to settle pending attempts after a configuration change. A policy change invalidates an unconsumed review. No schema change is needed.

The router receives native USDC in one payable call and sends the split through the canonical six-decimal ERC-20 USDC interface. The destination receives a standard token transfer whose sender is the router. The exchange must recognize that transfer inside the router transaction. An exchange’s Arc USDC listing and a successful Arc receipt alone establish neither account credit nor its deposit minimum. Before enabling the fee, obtain exchange support confirmation specific to router-originated Arc USDC transfers or separately approve limited live deposit validation. Confirm any Other exchange destination with the receiving exchange before using it. The enabled CEX review asks users to verify contract-originated deposit support and the net amount against their account’s minimum.

Circle Wallets SDK 10.8.1 accepts a decimal native `amount` for both fee estimation and the contract-execution challenge. Termul already uses these payable fields for invoice payments. The new router’s live Arc precompile behavior, Circle challenge, and exchange crediting still require validation before enabling.

References

- [Circle user-controlled SDK 10.8.1](https://www.npmjs.com/package/@circle-fin/user-controlled-wallets/v/10.8.1)
- [Arc indexing and simulation guidance](https://www.arc.io/blog/indexing-and-simulating-arc-correctly)
- [Arc exchange integration guide](https://www.arc.io/blog/integrating-arc-for-deposits-and-withdrawals)
- [Binance Arc USDC listing](https://www.binance.com/en/support/announcement/detail/60d9115a95ed4855ad70af192e996aef) and [smart contract deposit guidance](https://www.binance.com/en/blog/security/7224461660301014412)
- [Bybit deposit method guidance](https://www.bybit.com/en/help-center/article/How-to-Make-an-On-Chain-Crypto-Deposit-To-Bybit)
- [OKX deposit guidance](https://www.okx.com/help/deposit-session)
- [Kraken deposit-method guidance](https://support.kraken.com/articles/how-to-transition-to-unified-evm-deposit-methods-technical-overview-for-api-users)

## Manual deployment after operator approval

Use the existing encrypted Foundry account alias. Foundry prompts for the keystore password when signing. The address and alias below are placeholders for public account information. Keep the fee disabled during deployment and validation. Run from the existing checkout.

```bash
cd /home/deseti213/projects/Termul/contracts
export ARC_RPC_URL=https://rpc.mainnet.arc.io
export TERMUL_DEPLOYER_ACCOUNT='<existing Foundry account alias>'
export TERMUL_DEPLOYER_ADDRESS='<existing deployer public address>'

test "$(cast chain-id --rpc-url "$ARC_RPC_URL")" = 5042
forge test --offline --match-contract TermulWithdrawalRouterTest
forge script script/DeployTermulWithdrawalRouter.s.sol:DeployTermulWithdrawalRouter \
  --rpc-url "$ARC_RPC_URL" --chain 5042 --sender "$TERMUL_DEPLOYER_ADDRESS"
```

Inspect the simulation and estimated gas. Only the operator may run the following broadcast command.

```bash
forge script script/DeployTermulWithdrawalRouter.s.sol:DeployTermulWithdrawalRouter \
  --rpc-url "$ARC_RPC_URL" --chain 5042 --sender "$TERMUL_DEPLOYER_ADDRESS" \
  --account "$TERMUL_DEPLOYER_ACCOUNT" --broadcast
```

Save the actual router address and deployment transaction hash from the successful broadcast. Compare the deployed runtime, then generate standard JSON for Solidity source verification in the Arc Explorer.

```bash
export TERMUL_WITHDRAWAL_ROUTER_ADDRESS='<actual deployed router address>'
cast keccak "$(cast code "$TERMUL_WITHDRAWAL_ROUTER_ADDRESS" --rpc-url "$ARC_RPC_URL")"
cast keccak "$(forge inspect --offline TermulWithdrawalRouter deployedBytecode)"
forge verify-contract "$TERMUL_WITHDRAWAL_ROUTER_ADDRESS" src/TermulWithdrawalRouter.sol:TermulWithdrawalRouter \
  --chain 5042 --show-standard-json-input > /tmp/termul-withdrawal-router-standard-input.json
```

Use `https://explorer.arc.io` to open the actual deployed address and submit the standard JSON input with Solidity 0.8.24 and no constructor arguments. The standard input carries the optimizer and EVM settings. Verify that the two runtime hashes match each other and the pinned server hash, and that the explorer shows the reviewed source. Check the deployment receipt and the router’s `CHAIN_ID()`, `USDC()`, `TREASURY()`, and `FEE_BPS()` values before enabling the fee.
