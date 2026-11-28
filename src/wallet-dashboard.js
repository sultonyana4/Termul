import { createFiatDeposit } from './onramp-deposit.js';
import { formatUnits, isAddress, zeroAddress } from 'viem';
import { encode } from 'uqr';
import { arcNetwork } from './arc-network.js';
import { transactionExplorerUrl } from './transaction-dialog.js';
import { assertWalletProvider, sameWallet } from './wallet-provider.js';

const byId = id => document.getElementById(id);
const dialog = byId('deposit-dialog');
const deposit = byId('wallet-deposit');
const dashboardCopy = byId('dashboard-copy');
const qr = byId('deposit-qr');
const title = byId('deposit-title');
const description = byId('deposit-description');
const methods = byId('deposit-methods');
const receive = byId('deposit-receive');
const depositAddress = byId('deposit-address');
const dashboardAddress = byId('dashboard-address');
const dashboardFeedback = byId('wallet-address-feedback');
const depositFeedback = byId('deposit-feedback');
const transfer = byId('deposit-crypto');
const activity = byId('activity-list');
const activityDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
let dashboardWallet;
let dialogWallet;
let depositRevision = 0;

function receivingWallet() {
  const wallet = window.termulWallet?.getSelection();
  const session = window.termulWallet?.session;
  if (!arcNetwork.error && wallet?.chainId === arcNetwork.id && isAddress(wallet.address)
      && wallet.address.toLowerCase() !== zeroAddress && (session?.hasAccountAccess?.() ?? session?.isAuthenticated())) {
    return wallet;
  }
}

function addressIsCurrent(expected) {
  const wallet = receivingWallet();
  return expected?.type === wallet?.type && sameWallet(expected, wallet) && sameWallet(expected, dashboardWallet);
}

async function verifyReceivingWallet(wallet) {
  if (!addressIsCurrent(wallet)) throw new Error('Wallet changed.');
  if (wallet.type === 'external') {
    await assertWalletProvider(await window.termulWallet.getProvider(wallet), wallet.address);
  }
  if (!addressIsCurrent(wallet)) throw new Error('Wallet changed.');
}

const fiat = createFiatDeposit({
  dialog,
  wallet: () => dialogWallet,
  isCurrent: wallet => dialog.open && addressIsCurrent(wallet),
  verifyWallet: verifyReceivingWallet,
  show() {
    clearReceive();
    title.textContent = 'Buy USDC';
    description.textContent = 'Confirm the wallet receiving your USDC.';
    methods.hidden = true;
    title.focus();
  },
  back() {
    showMethods();
    title.focus();
    void fiat.checkAvailability();
  },
  notify: message => { dashboardFeedback.textContent = message; },
  refresh: wallet => window.arusPayRefreshSync?.(wallet),
});

function clearReceive() {
  depositRevision++;
  transfer.disabled = false;
  receive.hidden = true;
  qr.width = qr.height = 0;
  depositAddress.textContent = '';
  depositFeedback.textContent = '';
}

function showMethods() {
  fiat.reset();
  clearReceive();
  title.textContent = 'Deposit funds';
  description.textContent = 'Choose how to fund your wallet.';
  methods.hidden = false;
}

function drawAddress(address) {
  const { size, data } = encode(address, { border: 4, ecc: 'M' });
  const scale = 6;
  qr.width = qr.height = size * scale;
  const context = qr.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, qr.width, qr.height);
  context.fillStyle = '#080b13';
  for (const [y, row] of data.entries()) {
    for (const [x, dark] of row.entries()) {
      if (dark) context.fillRect(x * scale, y * scale, scale, scale);
    }
  }
}

deposit.addEventListener('click', () => {
  if (dialog.open || !addressIsCurrent(dashboardWallet)) return;
  dialogWallet = dashboardWallet;
  showMethods();
  dialog.showModal();
  title.focus();
  void fiat.checkAvailability();
});

dialog.addEventListener('close', () => {
  if (dialog.open) return;
  dialogWallet = undefined;
  showMethods();
  // The original trigger disappears when the wallet disconnects or loses Arc access.
  if (deposit.disabled || !deposit.getClientRects().length) {
    document.querySelector('#workspace:not(.hidden) .topbar .brand')?.focus();
  }
});

transfer.addEventListener('click', async () => {
  const wallet = dialogWallet;
  const revision = ++depositRevision;
  transfer.disabled = true;
  depositFeedback.textContent = 'Checking your wallet…';
  try {
    await verifyReceivingWallet(wallet);
    if (!dialog.open || revision !== depositRevision) return;
    drawAddress(wallet.address);
    depositAddress.textContent = wallet.address;
    title.textContent = 'Transfer crypto';
    description.textContent = `USDC · ${arcNetwork.name}`;
    receive.hidden = false;
    methods.hidden = true;
    depositFeedback.textContent = '';
    title.focus();
  } catch {
    if (!dialog.open || revision !== depositRevision) return;
    showMethods();
    depositFeedback.textContent = 'Could not confirm your Arc wallet. Check your wallet and try again.';
    transfer.focus();
  }
});

byId('deposit-back').addEventListener('click', () => {
  showMethods();
  void fiat.checkAvailability();
  transfer.focus();
});

async function copyAddress(wallet, feedback, valid) {
  const current = () => valid() && addressIsCurrent(wallet);
  if (!current()) return;
  try {
    await verifyReceivingWallet(wallet);
    if (!current()) return;
  } catch {
    if (!current()) return;
    if (feedback === depositFeedback) {
      showMethods();
      transfer.focus();
    }
    feedback.textContent = 'Could not confirm your Arc wallet. Check your wallet and try again.';
    return;
  }
  try {
    await navigator.clipboard.writeText(wallet.address);
    if (current()) feedback.textContent = 'Wallet address copied.';
  } catch {
    if (current()) feedback.textContent = 'Could not copy the address. Select it to copy it manually.';
  }
}

dashboardCopy.addEventListener('click', () => void copyAddress(dashboardWallet, dashboardFeedback, () => true));
byId('deposit-copy').addEventListener('click', () => {
  const revision = depositRevision;
  void copyAddress(dialogWallet, depositFeedback, () => dialog.open && !receive.hidden && revision === depositRevision);
});

function sync(visible) {
  const next = visible ? receivingWallet() : undefined;
  if ((!next && !dashboardWallet) || (next?.type === dashboardWallet?.type && sameWallet(next, dashboardWallet))) return;
  dashboardWallet = next;
  if (dialog.open) {
    fiat.reset({ notify: false });
    clearReceive();
    dialog.close();
  }
  dashboardAddress.textContent = next?.address ?? '';
  dashboardFeedback.textContent = '';
  dashboardCopy.disabled = deposit.disabled = !next;
}

const activityMessages = {
  loading: 'Checking verified Termul invoice activity…',
  partial: 'Invoice history is still syncing.',
  error: 'Invoice activity is unavailable. Refresh to try again.',
  invalid: 'Verified invoice activity could not be read.',
  disconnected: 'Connect a wallet to see verified Termul invoice activity.',
};
function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function renderActivity(invoices, state) {
  const events = invoices.flatMap(invoice => {
    const created = { invoice, title: 'Invoice created', date: invoice.createdBlockTime, hash: invoice.createTxHash, icon: '•' };
    const received = { invoice, title: 'Payment received', date: invoice.paidBlockTime, hash: invoice.paymentTxHash, icon: '↓' };
    return invoice.status === 'paid' ? [created, received] : [created];
  }).filter(event => transactionExplorerUrl(arcNetwork, event.hash) && /^\d+$/.test(event.invoice.amountBase ?? ''))
    .sort((first, second) => (Date.parse(second.date) || 0) - (Date.parse(first.date) || 0))
    .slice(0, 8);
  if (!events.length) {
    activity.replaceChildren(element('p', activityMessages[state] ?? 'No verified Termul invoice activity yet.', 'empty-state'));
    return;
  }
  const rows = events.map(({ invoice, title, date, hash, icon }) => {
    const row = element('div', '', 'activity-item');
    const mark = element('span', icon, 'activity-mark');
    mark.setAttribute('aria-hidden', 'true');
    const copy = element('div', '', 'activity-copy');
    const timestamp = Number.isFinite(Date.parse(date)) ? ` · ${activityDate.format(new Date(date))}` : '';
    copy.append(element('strong', title), element('span', `${invoice.id} · Confirmed${timestamp}`));
    const amount = element('span', `${formatUnits(BigInt(invoice.amountBase), arcNetwork.chain.nativeCurrency.decimals)} USDC`, 'activity-amount');
    const link = element('a', 'View on Arc Explorer', 'table-link');
    link.href = transactionExplorerUrl(arcNetwork, hash);
    link.target = '_blank';
    link.rel = 'noreferrer';
    row.append(mark, copy, amount, link);
    return row;
  });
  if (state === 'partial') rows.push(element('p', activityMessages.partial, 'hint'));
  activity.replaceChildren(...rows);
}

window.termulWalletDashboard = { sync, renderActivity };
