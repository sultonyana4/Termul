# Termul UX and Wallet Funding Roadmap

## Product direction

Termul is a global DeFi fintech application. All user-facing text uses natural US English. Arc Mainnet remains the primary network and USDC remains the primary currency. Termul supports Circle User-Controlled Wallet and External Web3 Wallet.

The interface uses a modern, minimal, premium dark design with mint accents. Arc Portal is a UX reference, and Termul retains its own branding. Product positioning is global and market-neutral, including in Indonesia.

## Approved roadmap

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | Persistent Authentication | **PASSED** locally. Operator manual acceptance 10/10. |
| 2 | Modern Circle Email Onboarding | Not started |
| 3 | Create Invoice Redesign | Not started |
| 4 | Global UI/UX Modernization | Not started |
| 5 | Wallet Dashboard with balances, assets, activity, Deposit and Withdraw | Not started |
| 6 | Crypto Deposit with Arc wallet address, QR code and copy-address functionality | Not started |
| 7 | Official Arc Onramp Kit for fiat deposits | Not started |
| 8 | USDC Withdrawal to External Web3 Wallets and global crypto exchanges supporting Arc | Not started |
| 9 | Integration, security and regression testing | Not started |
| 10 | Production release following explicit operator approval | Not started |

## Phase 1 local checkpoint — November 28, 2026

Local implementation and operator manual acceptance both **PASSED**. Using an existing Circle email account, the operator verified sign-in, wallet identity and balance, page refresh, tab closure and reopening, full Chrome shutdown and restart, local backend restart, computer restart, the same wallet address and transaction history, cross-tab logout, and sign-in again without duplicate wallet creation.

Live Circle provider validation remains a production release gate. Confirm that renewal works after the Circle access token expires, that repeated credential rotation works with the replacement credentials Circle returns, and that renewal works after nearly seven days offline. If Circle requires an earlier email OTP, Termul keeps the valid account session and requests wallet reauthentication when needed. Production release requires explicit operator approval.

## Funding

- **Transfer Crypto** supports direct transfers on Arc Mainnet.
- **Buy with Fiat** uses the official Circle Arc Onramp Kit, subject to provider payment methods and regional availability.
- **Withdraw** offers External Wallet and Crypto Exchange destinations. Global exchange references are Binance, OKX, Bybit and Kraken. Reverify actual USDC deposit support on Arc before implementing each reference. Display logos for informational purposes without implying a partnership.
- Withdrawals require recipient address validation, supported-network confirmation, balance checks, actual network fee estimation, safe MAX calculation, transaction review, wallet authorization and transaction recovery.
- Fiat offramp is deferred until an appropriate official solution is available. Cross-chain deposit expansion requires separate approval.

## Revenue policy

Account and wallet creation, crypto and fiat deposits, withdrawals, and invoice creation and payments carry no Termul fee. Swap and bridge retain the existing 0.1% LI.FI integrator fee. Disclose applicable network and provider fees separately.

## Development rules

Use one project directory and one dedicated development branch. Work on one phase at a time and test locally first. Obtain explicit approval for production changes and scope expansion. Preserve existing smart contracts, financial functionality and fee configuration.
