// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {TermulWithdrawalRouter} from "../src/TermulWithdrawalRouter.sol";

interface WithdrawalDeploymentVm {
    function startBroadcast() external;
    function stopBroadcast() external;
}

contract DeployTermulWithdrawalRouter {
    WithdrawalDeploymentVm private constant VM =
        WithdrawalDeploymentVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (TermulWithdrawalRouter router) {
        require(block.chainid == 5042, "Arc Mainnet required");
        VM.startBroadcast();
        router = new TermulWithdrawalRouter();
        VM.stopBroadcast();
    }
}
