// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IArcWithdrawalUSDC {
    function transfer(address recipient, uint256 amount) external returns (bool);
}

/// @notice Splits native Arc USDC funding into standard ERC-20 USDC transfers.
contract TermulWithdrawalRouter {
    uint256 public constant CHAIN_ID = 5042;
    uint256 public constant FEE_BPS = 10;
    uint256 public constant NATIVE_SCALE = 1e12;
    address public constant USDC = 0x3600000000000000000000000000000000000000;
    address public constant TREASURY = 0xeE640148243089B7C0674ABF4DFA116aAF919BF9;

    bool private entered;

    error WrongChain();
    error InvalidRecipient();
    error InvalidAmount();
    error DistributionFailed();
    error ReentrantCall();

    event Withdrawal(address indexed sender, address indexed recipient, address indexed treasury,
        uint256 gross, uint256 net, uint256 fee);

    function withdraw(address recipient, uint256 gross) external payable returns (bool) {
        if (block.chainid != CHAIN_ID) revert WrongChain();
        if (entered) revert ReentrantCall();
        if (recipient == address(0) || recipient == msg.sender || recipient == address(this) ||
            recipient == TREASURY || recipient == USDC) revert InvalidRecipient();
        // Compare quotient and remainder to avoid overflowing on oversized inputs.
        if (gross == 0 || msg.value / NATIVE_SCALE != gross || msg.value % NATIVE_SCALE != 0) {
            revert InvalidAmount();
        }
        entered = true;
        uint256 openingBalance = address(this).balance - msg.value;
        uint256 fee = gross / (10_000 / FEE_BPS);
        uint256 net = gross - fee;
        if (!IArcWithdrawalUSDC(USDC).transfer(recipient, net)) revert DistributionFailed();
        if (fee != 0 && !IArcWithdrawalUSDC(USDC).transfer(TREASURY, fee)) revert DistributionFailed();
        if (address(this).balance != openingBalance) revert DistributionFailed();
        entered = false;
        emit Withdrawal(msg.sender, recipient, TREASURY, gross, net, fee);
        return true;
    }
}
