import { formatUnits, parseUnits } from 'viem';

export const MAX_UINT256 = (1n << 256n) - 1n;
const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const dateFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

function quantityFrom(value) {
  if (!/^\d+$/.test(value) || BigInt(value) < 1n) throw new Error('Quantity must be a positive whole number.');
  return BigInt(value);
}
function priceFrom(value) {
  const normalized = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(normalized)) {
    throw new Error('Enter a positive USDC amount with no more than six decimal places.');
  }
  const amount = parseUnits(normalized, 18);
  if (amount <= 0n || amount > MAX_UINT256) throw new Error('Invoice amount is outside the contract range.');
  return amount;
}
function expiryFrom(value) {
  if (!value) throw new Error('Choose an invoice due date.');
  const date = new Date(value + 'T23:59:59');
  const seconds = Math.floor(date.getTime() / 1000);
  if (!Number.isFinite(seconds) || seconds <= Math.floor(Date.now() / 1000)) {
    throw new Error('Due date must be in the future.');
  }
  return BigInt(seconds);
}
function draftAmount(total) {
  const [whole, fraction = ''] = formatUnits(total, 18).split('.');
  return numberFormat.format(BigInt(whole)) + '.' + fraction.padEnd(2, '0');
}
function lineFields(row) {
  return {
    description: row.querySelector('.item-description'),
    quantity: row.querySelector('.item-qty'),
    price: row.querySelector('.item-price'),
  };
}
function itemAmount({ price, quantity }) {
  return quantityFrom(quantity.value) * priceFrom(price.value);
}

export function readInvoiceAmount(rows) {
  let total = 0n;
  const descriptions = [];
  for (const row of rows) {
    const fields = lineFields(row);
    total += itemAmount(fields);
    const description = fields.description.value.trim();
    if (description) descriptions.push(description);
  }
  if (total > MAX_UINT256) throw new Error('Invoice total exceeds the contract range.');
  return { total, description: descriptions.join(', ') };
}

export function createInvoiceForm(form) {
  const find = id => form.ownerDocument.getElementById(id);
  const rowList = find('line-items');
  const rows = () => [...rowList.querySelectorAll('.invoice-line')];
  const first = rows()[0];
  const template = first.cloneNode(true);
  const fields = find('invoice-form-fields');
  const add = find('add-line');
  const submit = form.querySelector('[type="submit"]');
  const status = find('invoice-create-status');
  const previewItems = find('preview-items');
  const due = find('due-date');
  const errors = new Map();
  let nextLineId = 2;

  const text = (id, value) => { find(id).textContent = value; };
  function errorFor(input) {
    if (input.validity.badInput) return 'Enter a valid value.';
    if (input.validity.valueMissing) return 'Complete this field.';
    if (input.validity.typeMismatch) return 'Enter a valid email address.';
    try {
      if (input.classList.contains('item-qty')) quantityFrom(input.value);
      if (input.classList.contains('item-price')) priceFrom(input.value);
      if (input === due) expiryFrom(input.value);
    } catch (error) { return error.message; }
    return input.validity.valid ? '' : input.validationMessage;
  }
  function showError(input, message = errorFor(input)) {
    let error = errors.get(input);
    if (!error && !message) return;
    if (!error) {
      error = document.createElement('p');
      error.id = input.id + '-error';
      error.className = 'invoice-field-error';
      error.setAttribute('aria-live', 'polite');
      input.after(error);
      input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), error.id].filter(Boolean).join(' '));
      errors.set(input, error);
    }
    input.setAttribute('aria-invalid', message ? 'true' : 'false');
    error.hidden = !message;
    error.textContent = message;
  }
  function previewLine(row, index) {
    const values = lineFields(row);
    const item = document.createElement('li');
    const name = document.createElement('div');
    const terms = document.createElement('small');
    const total = document.createElement('strong');
    name.textContent = values.description.value.trim() || 'Item ' + (index + 1) + ' description';
    try {
      const price = draftAmount(priceFrom(values.price.value));
      terms.textContent = numberFormat.format(quantityFrom(values.quantity.value)) + ' × ' + price + ' USDC';
      total.textContent = draftAmount(itemAmount(values));
    } catch {
      terms.textContent = 'Quantity and unit price';
      total.textContent = '—';
    }
    name.append(terms);
    item.append(name, total);
    return item;
  }
  function render() {
    const active = rows();
    text('preview-client', find('client-name').value.trim() || 'Client name');
    text('preview-email', find('client-email').value.trim() || 'Client email');
    const date = new Date(due.value + 'T00:00:00');
    text('preview-due', Number.isFinite(date.getTime()) ? dateFormat.format(date) : 'Select a date');
    const note = find('invoice-note').value.trim();
    text('preview-note', note);
    find('preview-note-section').hidden = !note;
    previewItems.replaceChildren(...active.map(previewLine));
    let amount = '—';
    let hint = 'Enter a valid quantity and unit price for each item.';
    try {
      amount = draftAmount(readInvoiceAmount(active).total);
      hint = '';
    } catch (error) {
      if (active.every(row => lineFields(row).price.value) && error.message === 'Invoice total exceeds the contract range.') {
        hint = error.message;
      }
    }
    text('preview-total', amount);
    text('preview-amount-hint', hint);
    find('preview-amount-hint').hidden = !hint;
  }
  function renumber() {
    rows().forEach((row, index) => {
      row.querySelector('legend').textContent = 'Item ' + (index + 1);
      row.querySelector('.invoice-remove-line').setAttribute('aria-label', 'Remove item ' + (index + 1));
    });
  }
  add.addEventListener('click', () => {
    const row = template.cloneNode(true);
    const id = nextLineId++;
    for (const [name, input] of Object.entries(lineFields(row))) {
      const label = row.querySelector('label[for="' + input.id + '"]');
      input.id = 'invoice-item-' + id + '-' + name;
      label.htmlFor = input.id;
    }
    row.querySelector('.invoice-remove-line').hidden = false;
    rowList.append(row);
    renumber();
    render();
    lineFields(row).description.focus();
  });
  rowList.addEventListener('click', event => {
    const remove = event.target.closest('.invoice-remove-line');
    if (!remove || remove.hidden) return;
    const row = remove.closest('.invoice-line');
    const next = row.nextElementSibling;
    for (const input of Object.values(lineFields(row))) errors.delete(input);
    row.remove();
    renumber();
    render();
    (next ? lineFields(next).description : add).focus();
  });
  form.addEventListener('invalid', event => showError(event.target), true);
  form.addEventListener('focusout', event => {
    if (event.target.matches('input') && (event.target.value || errors.has(event.target))) showError(event.target);
  });
  form.addEventListener('input', event => {
    if (errors.has(event.target)) showError(event.target);
    render();
  });
  function setStatus(phase = '', message = '') {
    status.dataset.phase = phase;
    status.textContent = message;
  }
  render();

  return {
    amount: () => readInvoiceAmount(rows()),
    expiry: () => expiryFrom(due.value),
    validate() {
      if (!form.reportValidity()) return false;
      for (const input of form.querySelectorAll('input')) {
        const error = errorFor(input);
        if (!error) continue;
        showError(input, error);
        input.focus();
        return false;
      }
      return true;
    },
    reset() {
      form.reset();
      for (const [input, error] of errors) {
        input.removeAttribute('aria-invalid');
        input.removeAttribute('aria-describedby');
        error.remove();
      }
      errors.clear();
      rows().slice(1).forEach(row => row.remove());
      renumber();
      setStatus();
      render();
    },
    setStatus,
    releaseRecovery() {
      if (submit.hasAttribute('aria-busy')) return;
      submit.disabled = false;
      setStatus('', 'Previous attempt checked. Review your draft before submitting.');
    },
    setBusy(label = '', blocked = false) {
      fields.disabled = Boolean(label);
      submit.disabled = Boolean(label) || blocked;
      submit.textContent = label || 'Create invoice';
      if (label) submit.setAttribute('aria-busy', 'true');
      else submit.removeAttribute('aria-busy');
    },
  };
}
