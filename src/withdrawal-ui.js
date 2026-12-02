import { createVisiblePoll } from './arc-poll.js';
import { formatUnits, numberToHex } from 'viem';
import { arcNetwork } from './arc-network.js';
import { withdrawalCall, withdrawalScale } from './withdrawal-fee.js';
import { assertWalletProvider, sameWallet } from './wallet-provider.js';
import { withdrawalEndpoint } from './withdrawal-request.js';
import { transactionDialogFor, transactionExplorerUrl } from './transaction-dialog.js';

const byId = id => document.getElementById(id);
const dialog = byId('withdrawal-dialog');
const transactions = transactionDialogFor(byId('transaction-dialog'));
const popupScope = Symbol('circle-withdrawal');
const network = { name: arcNetwork.name, explorerUrl: arcNetwork.explorerUrl, explorerName: 'Arc Explorer' };
const draft = byId('withdrawal-draft');
const button = byId('wallet-withdraw');
const status = byId('withdrawal-status');
const reviewPanel = byId('withdrawal-review');
const maximum = byId('withdrawal-max');
const sendButton = byId('withdrawal-send');
const historyPanel = byId('withdrawal-history');
const historyStatus = byId('withdrawal-history-status');
const recordsNode = byId('withdrawal-history-list');
const historyRefresh = byId('withdrawal-refresh');
const available = fetch(withdrawalEndpoint, { cache: 'no-store', redirect: 'error' })
  .then(async response => response.ok ? await response.json() : {}).catch(() => ({}));
let routerFeeRequested = false;
let selected, review, generation = 0, submitting = false, checking = false;
const announced = new Set();
const circleAttempts = new Set();
let pendingHistory = false;
let recoveryOffset = 0;
const active = phase => ['awaiting', 'uncertain', 'pending'].includes(phase);
const labels = { awaiting: 'Awaiting authorization or submission', uncertain: 'Submission uncertain', pending: 'Pending confirmation',
  confirmed: 'Confirmed on Arc', failed: 'Transaction reverted', cancelled: 'Authorization cancelled or expired' };
const value = id => byId('withdrawal-' + id).value;
const current = expected => sameWallet(selected, expected) && sameWallet(expected, window.termulWallet?.getSelection());
const api = (wallet, input, guard) => window.termulWallet.session.withdrawal(wallet, input, guard);
const usdc = (amount, decimals) => formatUnits(BigInt(amount), decimals) + ' USDC';

function clearReview() {
  generation++;
  review = undefined;
  draft.hidden = false;
  reviewPanel.hidden = true;
  status.textContent = '';
  const routerConfirmation = byId('withdrawal-router-confirmation');
  const showRouterConfirmation = routerFeeRequested && value('destination') === 'exchange';
  routerConfirmation.hidden = !showRouterConfirmation;
  byId('withdrawal-router-deposit').required = showRouterConfirmation;
  byId('withdrawal-estimate').textContent = 'Network fee and total are calculated for review.';
}

function renderReview(record) {
  const pairs = [
    ['Sending wallet', record.sender], ['Destination', record.destination === 'exchange' ? record.exchange : 'External wallet'],
    ['Recipient', record.recipient], ['Network', 'Arc Mainnet'], ['Asset', 'USDC'],
    [record.feeBps ? 'Gross amount' : 'Amount', usdc(record.amountBase, 6)],
    ...(record.feeBps ? [['Recipient receives', usdc(record.netAmountBase, 6)]] : []),
    ['Estimated network fee', usdc(record.estimatedFee, 18)], ['Maximum network fee', usdc(record.fee, 18)],
    ['Termul fee', record.feeBps ? usdc(record.termulFeeBase, 6) + (record.termulFeeBase === '0' ? ' (rounded down)' : ' (0.1%)') : '0.00 USDC'],
    ['Estimated total debit', usdc(BigInt(record.amountBase) * withdrawalScale + BigInt(record.estimatedFee), 18)],
    ['Maximum total debit', usdc(BigInt(record.amountBase) * withdrawalScale + BigInt(record.fee), 18)],
  ];
  byId('withdrawal-review-details').replaceChildren(...pairs.flatMap(([key, content]) => {
    const term = document.createElement('dt');
    const details = document.createElement('dd');
    term.textContent = key;
    details.textContent = content;
    return [term, details];
  }));
  draft.hidden = true;
  reviewPanel.hidden = false;
  byId('withdrawal-title').focus();
}

function drawHistory(rows, wallet) {
  const nodes = rows.map(record => {
    const article = document.createElement('article');
    const heading = document.createElement('strong');
    heading.textContent = usdc(record.amountBase, 6) + ' · ' + labels[record.phase];
    article.append(heading);
    for (const text of [record.destination === 'exchange' ? record.exchange : 'External wallet', record.recipient,
      record.feeBps ? 'Recipient receives ' + usdc(record.netAmountBase, 6) +
        ' · Termul fee ' + usdc(record.termulFeeBase, 6) : '',
      new Date(record.createdAt).toLocaleString('en-US'), record.actualFee ? 'Actual network fee ' + usdc(record.actualFee, 18) : '']) {
      if (!text) continue;
      const p = document.createElement('p');
      p.textContent = text;
      article.append(p);
    }
    if (/^0x[\da-f]{64}$/i.test(record.hash ?? '')) {
      const link = document.createElement('a');
      link.className = 'table-link';
      link.href = arcNetwork.explorerUrl + '/tx/' + record.hash;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = record.hash;
      article.append(link);
    } else if (active(record.phase) && wallet.type === 'external') {
      const form = document.createElement('form');
      form.className = 'withdrawal-row';
      const input = document.createElement('input');
      input.className = 'field mono';
      input.required = true;
      input.pattern = '0x[0-9a-fA-F]{64}';
      input.setAttribute('aria-label', 'Arc transaction hash');
      input.placeholder = 'Arc transaction hash';
      const check = document.createElement('button');
      check.className = 'btn btn-quiet';
      check.textContent = 'Check hash';
      form.append(input, check);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (check.disabled || !current(wallet)) return;
        check.disabled = true;
        try { await api(wallet, { action: 'report', id: record.id, transactionHash: input.value }); await refresh(); }
        catch (error) { if (current(wallet)) historyStatus.textContent = error.message; }
        finally { check.disabled = false; }
      });
      article.append(form);
    }
    return article;
  });
  recordsNode.replaceChildren(...nodes);
  button.disabled = submitting || rows.some(row => active(row.phase));
  byId('withdraw-note').textContent = button.disabled && !submitting ? 'Check the active withdrawal in history before starting another.' : '';
}

async function refresh({ reconcile = true, recover = false } = {}) {
  const wallet = selected;
  if (!current(wallet) || checking) return;
  checking = true;
  historyRefresh.disabled = true;
  try {
    let { records } = await api(wallet, { action: 'history' });
    if (!current(wallet)) return;
    if (wallet.type === 'circle') {
      for (const row of records) if (active(row.phase)) circleAttempts.add(row.id);
    }
    let lookupFailed = false;
    if (reconcile) {
      const candidates = records.filter(row => active(row.phase));
      const count = Math.min(candidates.length, 3);
      const batch = new Set(Array.from({ length: count }, (_, offset) => candidates[(recoveryOffset + offset) % candidates.length].id));
      recoveryOffset = candidates.length ? (recoveryOffset + count) % candidates.length : 0;
      records = await Promise.all(records.map(async row => {
        if (!batch.has(row.id)) return row;
        try {
          return (await api(wallet, { action: 'status', id: row.id, ...(recover && wallet.type === 'circle' && { recover: true }) })).record;
        } catch (error) {
          if (recover && wallet.type === 'circle') throw error;
          lookupFailed = true;
          return row;
        }
      }));
    }
    if (!current(wallet)) return;
    historyStatus.textContent = records.length ? '' : 'No withdrawals yet.';
    drawHistory(records, wallet);
    for (const row of records) if (row.phase === 'confirmed' && !announced.has(row.id)) {
      announced.add(row.id);
      void window.arusPayRefreshSync?.(wallet);
    }
    if (wallet.type === 'circle') {
      const confirmed = records.find(row => row.phase === 'confirmed' &&
        circleAttempts.has(row.id) && transactionExplorerUrl(network, row.hash));
      if (confirmed) {
        const receipt = transactions.begin({ network, scope: popupScope, type: 'USDC withdrawal',
          amount: usdc(confirmed.amountBase, 6), detail: confirmed.recipient, origin: button,
          successTitle: 'Withdrawal Successful', assets: ['USDC'] });
        receipt.update('confirmed', { verifiedHash: confirmed.hash, message: 'Your withdrawal was confirmed on Arc.' });
      }
      for (const row of records) if (!active(row.phase)) circleAttempts.delete(row.id);
    }
    pendingHistory = records.some(row => active(row.phase));
    return !lookupFailed;
  } catch (error) {
    if (current(wallet)) {
      historyStatus.textContent = error.message;
      button.disabled = true;
    }
    return false;
  } finally {
    checking = false;
    historyRefresh.disabled = false;
    withdrawalPoll.update();
    if (selected && !current(wallet)) void refresh();
  }
}

async function quote(action) {
  const wallet = selected;
  if (!current(wallet) || submitting || maximum.disabled) return;
  const revision = generation;
  const input = { action, recipient: value('recipient').trim(), amount: value('amount'), destination: value('destination'),
    exchange: value('destination') === 'exchange' ? value('exchange') : '', chainId: 5042, asset: 'USDC',
    ...(action === 'review' && { confirmedNetwork: byId('withdrawal-network').checked,
      ...(routerFeeRequested && value('destination') === 'exchange' &&
        { confirmedRouterDeposit: byId('withdrawal-router-deposit').checked }) }) };
  maximum.disabled = true;
  draft.querySelector('[type="submit"]').disabled = true;
  status.textContent = 'Checking Arc balance and network fees…';
  try {
    const result = await api(wallet, input);
    if (!current(wallet) || generation !== revision || !dialog.open) return;
    if (action === 'max') {
      byId('withdrawal-router-deposit').checked = false;
      byId('withdrawal-amount').value = formatUnits(BigInt(result.quote.amountBase), 6);
      const { amountBase, estimatedFee, feeBps, termulFeeBase, netAmountBase } = result.quote;
      byId('withdrawal-estimate').textContent = 'Estimated network fee ' + usdc(estimatedFee, 18) +
        ' · estimated total debit ' + usdc(BigInt(amountBase) * withdrawalScale + BigInt(estimatedFee), 18) +
        (feeBps ? ' · Termul fee ' + usdc(termulFeeBase, 6) + ' · recipient receives ' + usdc(netAmountBase, 6) : '');
    } else {
      review = result.record;
      renderReview(review);
    }
    status.textContent = '';
  } catch (error) { if (current(wallet) && generation === revision) status.textContent = error.message; }
  finally { maximum.disabled = false; draft.querySelector('[type="submit"]').disabled = false; }
}

async function sendWithWeb3(provider, tx, wallet, id) {
  // A timeout cannot establish whether a wallet submitted. Keep the server reservation
  // and report a late result when this same wallet is still active.
  let timer;
  const complete = (async () => {
    let outcome;
    try { outcome = { transactionHash: await provider.request({ method: 'eth_sendTransaction', params: [tx] }) }; }
    catch (error) { outcome = error?.code === 4001 ? { declined: true } : {}; }
    if (current(wallet)) await api(wallet, { action: 'report', id, ...outcome });
  })();
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 120_000); });
  try {
    if (await Promise.race([complete.then(() => true), timeout])) return;
    void complete.then(() => { if (current(wallet)) void refresh(); }).catch(() => {});
    if (current(wallet)) await api(wallet, { action: 'report', id });
  } finally { clearTimeout(timer); }
}

async function authorizeWithdrawal() {
  const wallet = selected;
  const terms = review;
  if (!terms || !current(wallet) || submitting) return;
  if (terms.expiresAt <= Date.now()) { clearReview(); status.textContent = 'The review expired. Review again.'; return; }
  submitting = true;
  sendButton.disabled = button.disabled = true;
  status.textContent = 'Awaiting wallet authorization…';
  const revision = generation;
  const stillCurrent = () => current(wallet) && generation === revision;
  try {
    const provider = wallet.type === 'external' ? await window.termulWallet.getProvider(wallet) : undefined;
    if (provider) await assertWalletProvider(provider, wallet.address);
    if (!stillCurrent()) return;
    if (wallet.type === 'circle') circleAttempts.add(terms.id);
    if (!provider) dialog.close();
    const { record } = await api(wallet, { action: 'begin', id: terms.id, confirmed: true }, stillCurrent);
    if (!stillCurrent()) return;
    if (provider) {
      await assertWalletProvider(provider, wallet.address);
      if (!stillCurrent()) return;
      const call = withdrawalCall(terms);
      const execution = withdrawalCall(record);
      if (execution.to !== call.to || execution.value !== call.value || execution.data !== call.data ||
          record.id !== terms.id || record.gas !== terms.gas || record.price !== terms.price || record.tip !== terms.tip) {
        throw new Error('The withdrawal terms changed. Check withdrawal history.');
      }
      const tx = { from: wallet.address, to: call.to, value: numberToHex(call.value), chainId: numberToHex(5042),
        nonce: numberToHex(record.nonce), gas: numberToHex(BigInt(record.gas)),
        maxFeePerGas: numberToHex(BigInt(record.price)), maxPriorityFeePerGas: numberToHex(BigInt(record.tip)), data: call.data };
      await sendWithWeb3(provider, tx, wallet, record.id);
    }
    if (dialog.open) dialog.close();
    historyStatus.textContent = 'Check withdrawal history for the Arc status.';
  } catch (error) {
    if (current(wallet)) {
      historyStatus.textContent = error.message;
      if (dialog.open) { clearReview(); status.textContent = error.message; }
    }
  } finally {
    submitting = false;
    sendButton.disabled = false;
    void refresh();
  }
}

button.addEventListener('click', () => {
  if (button.disabled || !current(selected)) return;
  draft.reset();
  byId('withdrawal-exchange-fields').hidden = true;
  clearReview();
  byId('withdrawal-balance').textContent = 'Sending wallet ' + selected.address +
    ' · Available balance ' + byId('wallet-asset-usdc').textContent + ' USDC';
  dialog.showModal();
  byId('withdrawal-title').focus();
});
draft.addEventListener('input', event => {
  if (['withdrawal-destination', 'withdrawal-exchange', 'withdrawal-recipient', 'withdrawal-amount'].includes(event.target.id)) {
    byId('withdrawal-router-deposit').checked = false;
  }
  clearReview();
  byId('withdrawal-exchange-fields').hidden = value('destination') !== 'exchange';
});
draft.addEventListener('submit', event => { event.preventDefault(); void quote('review'); });
maximum.addEventListener('click', () => void quote('max'));
byId('withdrawal-edit').addEventListener('click', () => { clearReview(); byId('withdrawal-recipient').focus(); });
sendButton.addEventListener('click', () => void authorizeWithdrawal());
historyRefresh.addEventListener('click', () => void refresh({ recover: true }));
dialog.addEventListener('close', () => { if (!submitting) clearReview(); });

const withdrawalPoll = createVisiblePoll({ visible: () => Boolean(selected) && !historyPanel.hidden,
  pending: () => pendingHistory, run: () => refresh(), base: 8000 });

window.termulWithdrawals = {
  sync(visible) {
    const wallet = visible ? window.termulWallet?.getSelection() : undefined;
    if ((!wallet && !selected) || sameWallet(wallet, selected)) return;
    selected = wallet;
    pendingHistory = false;
    recoveryOffset = 0;
    withdrawalPoll.update();
    circleAttempts.clear();
    transactions.clear(popupScope);
    clearReview();
    if (dialog.open) dialog.close();
    button.disabled = true;
    historyPanel.hidden = true;
    recordsNode.replaceChildren();
    byId('withdraw-note').textContent = '';
    if (!wallet || wallet.chainId !== 5042) return;
    void available.then(({ enabled, routerFeeRequested: configured }) => {
      if (!current(wallet)) return;
      routerFeeRequested = configured === true;
      byId('withdrawal-amount-label').textContent = routerFeeRequested ? 'Gross amount in USDC' : 'Amount in USDC';
      if (!enabled) { byId('withdraw-note').textContent = 'Withdrawals are unavailable.'; return; }
      historyPanel.hidden = false;
      historyStatus.textContent = 'Loading withdrawals…';
      void refresh();
    });
  },
};
