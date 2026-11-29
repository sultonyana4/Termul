// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {TermulWithdrawalRouter} from "../src/TermulWithdrawalRouter.sol";

interface WithdrawalTestVm {
    function chainId(uint256 id) external;
    function etch(address target, bytes calldata code) external;
    function deal(address account, uint256 balance) external;
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
    function expectEmit(bool, bool, bool, bool, address) external;
}

WithdrawalTestVm constant VM = WithdrawalTestVm(address(uint160(uint256(keccak256("hevm cheat code")))));

// Mirrors the Arc USDC interface over the native ledger in a standard local EVM.
contract ArcUSDCLedgerMock {
    address private rejected;
    event Transfer(address indexed from, address indexed to, uint256 amount);

    function rejectTransfersTo(address account) external { rejected = account; }

    function transfer(address to, uint256 amount) external returns (bool) {
        uint256 value = amount * 1e12;
        if (to == rejected || msg.sender.balance < value) return false;
        VM.prank(msg.sender);
        (bool paid,) = to.call{value: value}("");
        if (!paid) return false;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

contract TermulWithdrawalRouterTest {
    address private constant SENDER = address(0x1234);
    address private constant RECIPIENT = address(0x5678);
    uint256 private constant SCALE = 1e12;
    TermulWithdrawalRouter private router;

    event Withdrawal(address indexed sender, address indexed recipient, address indexed treasury,
        uint256 gross, uint256 net, uint256 fee);

    function setUp() external {
        VM.chainId(5042);
        router = new TermulWithdrawalRouter();
        VM.etch(router.USDC(), address(new ArcUSDCLedgerMock()).code);
        VM.deal(SENDER, 100 ether);
    }

    function assertSplit(uint256 gross) private {
        uint256 fee = gross / 1000;
        uint256 senderBefore = SENDER.balance;
        uint256 recipientBefore = RECIPIENT.balance;
        address treasury = router.TREASURY();
        uint256 treasuryBefore = treasury.balance;
        VM.expectEmit(true, true, true, true, address(router));
        emit Withdrawal(SENDER, RECIPIENT, treasury, gross, gross - fee, fee);
        VM.prank(SENDER);
        require(router.withdraw{value: gross * SCALE}(RECIPIENT, gross));
        require(SENDER.balance == senderBefore - gross * SCALE, "gross debit");
        require(RECIPIENT.balance == recipientBefore + (gross - fee) * SCALE, "net credit");
        require(treasury.balance == treasuryBefore + fee * SCALE, "treasury credit");
        require(address(router).balance == 0, "retained funds");
    }

    function testExactTenBps() external { assertSplit(100e6); }
    function testRoundDownWithoutMinimum() external { assertSplit(999); assertSplit(1_999); }
    function testLargeAmountIsUncapped() external {
        uint256 gross = 1e51 + 999;
        VM.deal(SENDER, gross * SCALE);
        assertSplit(gross);
    }

    function testInvalidRecipients() external {
        address[5] memory invalid = [address(0), SENDER, address(router), router.TREASURY(), router.USDC()];
        for (uint256 i; i < invalid.length; ++i) {
            VM.expectRevert(TermulWithdrawalRouter.InvalidRecipient.selector);
            VM.prank(SENDER);
            router.withdraw{value: SCALE}(invalid[i], 1);
        }
    }

    function testInvalidGrossOrNativeValue() external {
        VM.expectRevert(TermulWithdrawalRouter.InvalidAmount.selector);
        VM.prank(SENDER);
        router.withdraw(RECIPIENT, 0);
        VM.expectRevert(TermulWithdrawalRouter.InvalidAmount.selector);
        VM.prank(SENDER);
        router.withdraw{value: SCALE + 1}(RECIPIENT, 1);
        VM.expectRevert(TermulWithdrawalRouter.InvalidAmount.selector);
        VM.prank(SENDER);
        router.withdraw{value: SCALE}(RECIPIENT, 2);
    }

    function testWrongChain() external {
        VM.chainId(1);
        VM.expectRevert(TermulWithdrawalRouter.WrongChain.selector);
        VM.prank(SENDER);
        router.withdraw{value: SCALE}(RECIPIENT, 1);
    }

    function testTreasuryFailureRollsBackRecipientCredit() external {
        ArcUSDCLedgerMock(router.USDC()).rejectTransfersTo(router.TREASURY());
        VM.expectRevert(TermulWithdrawalRouter.DistributionFailed.selector);
        VM.prank(SENDER);
        router.withdraw{value: 1 ether}(RECIPIENT, 1e6);
        require(RECIPIENT.balance == 0 && SENDER.balance == 100 ether && address(router).balance == 0);
    }

    function testRecipientFailureRollsBackEverything() external {
        ArcUSDCLedgerMock(router.USDC()).rejectTransfersTo(RECIPIENT);
        uint256 treasuryBefore = router.TREASURY().balance;
        VM.expectRevert(TermulWithdrawalRouter.DistributionFailed.selector);
        VM.prank(SENDER);
        router.withdraw{value: 1 ether}(RECIPIENT, 1e6);
        require(router.TREASURY().balance == treasuryBefore && SENDER.balance == 100 ether);
    }
}
