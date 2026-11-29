import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { SWAP_TOKENS } from './swap-quote.js';

export const withdrawalBps = 10;
export const withdrawalTreasury = '0xeE640148243089B7C0674ABF4DFA116aAF919BF9';
export const withdrawalScale = 10n ** 12n;
export const withdrawalRouterAbi = parseAbi([
  'function withdraw(address recipient, uint256 gross) payable returns (bool)',
  'event Withdrawal(address indexed sender, address indexed recipient, address indexed treasury, uint256 gross, uint256 net, uint256 fee)',
]);

export function withdrawalAmounts(amountBase, feeBps = 0) {
  const gross = BigInt(amountBase);
  const termulFee = gross * BigInt(feeBps) / 10_000n;
  return { gross, termulFee, net: gross - termulFee };
}

export function withdrawalCall({ router, recipient, amountBase }) {
  const gross = BigInt(amountBase);
  return router ? {
    to: router, value: gross * withdrawalScale,
    data: encodeFunctionData({ abi: withdrawalRouterAbi, functionName: 'withdraw', args: [recipient, gross] }),
  } : {
    to: SWAP_TOKENS.USDC.address, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, gross] }),
  };
}
