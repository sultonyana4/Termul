# USDC withdrawals on Arc Mainnet

The dashboard supports an external wallet or a centralized exchange deposit address. Binance, OKX, Bybit, and Kraken each published Arc USDC announcements. The interface treats their names as informational. Check the network, minimum deposit, and current availability in the receiving exchange account. A confirmed transaction proves the transfer on Arc. The receiving exchange controls when it credits an account.

## Safe operator preview

The browser fixture launches Termul on HTTP loopback in an isolated Chromium profile. It uses an in-memory journal, a simulated wallet, a mock Circle SDK frame, and mocked Arc reads and receipts. It requires no certificate, credentials, real wallet, or funds. Stop any process using port 5173 before starting it. In a desktop session with Google Chrome installed, run:

```bash
cd /home/deseti213/projects/Termul
PWDEBUG=1 TERMUL_CIRCLE_BROWSER_WITHDRAWAL_ONLY=1 TERMUL_WITHDRAWALS_MANUAL=circle \
  TERMUL_CHROMIUM="$(command -v google-chrome)" npm run test:circle:browser
```

Run again with `TERMUL_WITHDRAWALS_MANUAL=web3` for the Web3 path. The browser pauses on a prefilled draft using fixture values. Keep the prefilled recipient and restore the prefilled amount of 0.100001 USDC if you exercise MAX. The fake Web3 confirmation and Circle fixture approval are local buttons. Close the fixture or stop it with Ctrl+C.

1. Select External wallet and Centralized exchange. Check the exchange guidance and confirm that the recipient accepts USDC on Arc.
2. Exercise MAX and check the estimated network fee and total. Restore the prefilled amount. Review the full destination, fee cap, and zero Termul fee.
3. Edit the submission and confirm the previous review is cleared. Review again and click Authorize withdrawal. Confirm that a wallet approval appears only after that action.
4. Approve the simulated wallet request. Check the history, refresh the page if desired, and use Check status to verify pending and confirmed states and the wallet balance refresh.
5. Open Deposit and check that Transfer crypto and Buy with fiat remain available.

## Future release setup

Withdrawals default to disabled. An approved hosted release requires the additive `termul_withdrawals` migration and `TERMUL_WITHDRAWALS=enabled`. The endpoint uses existing hosted secrets, authenticated Circle sessions, Web3 proof records and service-only data access. The explicitly enabled local sidecar uses a separate ignored `.env.withdrawals.sqlite` journal. The browser preview command above uses mocked providers regardless of sidecar credentials.

The same ERC-20 USDC transfer runs in both paths. Arc native balance and ERC-20 balance are two views of one asset. Amounts use six decimals and gas uses native eighteen-decimal units. Circle estimates the exact contract call and creates an idempotent user authorization challenge using the reviewed fee caps. Web3 requests authorization with the exact call, nonce and fee caps. Confirmed status requires the matching canonical finalized receipt and transfer event.

An ambiguous submission keeps the wallet reserved. Status checks can recover Circle's reference-matched transaction or reconcile a Web3 hash against the reviewed nonce and transfer. If a Web3 wallet never returns a hash, obtain it from wallet activity before using Check hash. An unresolved attempt with no recoverable evidence stays locked for operator investigation. Live Circle challenge compatibility, live fee behavior, and a real finalized withdrawal require separate operator approval before production release.
