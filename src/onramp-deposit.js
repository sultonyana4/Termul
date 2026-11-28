import { onrampEndpoint } from './onramp-request.js';

const onrampOrigins = {
  production: 'https://onramp.arc.io',
  sandbox: 'https://onramp-sandbox.arc.io',
};

export function onrampWidgetOrigin(mode, origin, localOrigin) {
  if (origin === localOrigin) {
    if (origin === 'https://localhost:5173' && mode === 'local-mainnet') return onrampOrigins.production;
    if (origin === 'http://localhost:5173') {
      if (mode === 'mock') return origin;
      if (mode === 'sandbox') return onrampOrigins.sandbox;
    }
  }
  if (origin === 'https://termul.xyz' && mode === 'production') return onrampOrigins.production;
}

export function createFiatDeposit({ dialog, wallet, isCurrent, verifyWallet, show, back, notify, refresh }) {
  const get = id => dialog.querySelector('#' + id);
  const option = get('deposit-fiat');
  const optionText = get('deposit-fiat-status');
  const panel = get('deposit-onramp');
  const confirmation = get('onramp-confirmation');
  const container = get('onramp-widget');
  const testNote = get('onramp-test-note');
  const status = get('onramp-status');
  const continueButton = get('onramp-continue');
  const preparePopup = get('onramp-popup-prepare');
  const openPopup = get('onramp-popup-open');
  let availability;
  let availabilityRequest;
  let active;

  const baseFor = mode => onrampWidgetOrigin(mode, location.origin,
    import.meta.env.TERMUL_LOCAL_CIRCLE ? import.meta.env.TERMUL_LOCAL_ORIGIN : null);

  async function checkAvailability() {
    availabilityRequest?.abort();
    const controller = new AbortController();
    availabilityRequest = controller;
    option.disabled = true;
    optionText.textContent = 'Checking fiat deposit availability…';
    try {
      const result = await fetch(onrampEndpoint, {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
      });
      const config = result.ok && await result.json();
      if (controller.signal.aborted) return;
      availability = config?.enabled === true && baseFor(config.mode) ? config.mode : undefined;
    } catch {
      if (controller.signal.aborted) return;
      availability = undefined;
    }
    option.disabled = !availability;
    optionText.textContent = availability ? 'Buy USDC using supported payment methods.' : 'Fiat deposits are unavailable.';
  }

  function closeWidget(flow) {
    flow.instance++;
    flow.widget?.close();
    flow.widget = undefined;
    container.hidden = true;
  }

  function reset({ notify: report = true } = {}) {
    availabilityRequest?.abort();
    availability = undefined;
    option.disabled = true;
    const flow = active;
    active = undefined;
    if (flow) {
      flow.controller?.abort();
      closeWidget(flow);
      if (report && ['production', 'local-mainnet'].includes(flow.mode) && flow.submitted) {
        notify(flow.settled ? 'The provider reported settlement. Check your Arc wallet balance.'
          : 'Payment may still be processing. Check with the provider before starting another purchase.');
      }
    }
    panel.hidden = true;
    get('onramp-address').textContent = '';
    status.textContent = '';
  }

  function live(flow, instance = flow.instance) {
    return flow === active && instance === flow.instance && isCurrent(flow.wallet);
  }

  function finish(flow, message) {
    closeWidget(flow);
    status.textContent = message;
  }

  function lifecycle(flow) {
    const instance = ++flow.instance;
    const expired = () => {
      if (!live(flow, instance) || flow.settled) return;
      finish(flow, flow.submitted
        ? 'The session expired. Check payment status with your provider before trying again.'
        : 'The session expired. Request a new session to continue.');
      continueButton.hidden = flow.submitted;
    };
    return {
      onInitializationSuccess() {
        if (live(flow, instance) && !flow.submitted) status.textContent = 'Ready. Follow the provider’s instructions to continue.';
      },
      onInitializationError({ code }) {
        if (!live(flow, instance) || flow.submitted || code === flow.codes.INVALID_SESSION_TOKEN) return;
        finish(flow, 'The widget could not start.');
        if (flow.launch === 'iframe' && code === flow.codes.PAGE_NOT_LOADED) preparePopup.hidden = false;
        else continueButton.hidden = false;
      },
      onSessionExpired: expired,
      onDepositSubmitted({ payload }) {
        if (!live(flow, instance) || flow.settled) return;
        flow.submitted = true;
        status.textContent = payload?.settlementExpected === false
          ? 'The provider received your request. Follow its payment instructions and check your balance later.'
          : 'The provider received your request. Settlement is pending.';
      },
      onDepositSettled({ payload }) {
        if (!live(flow, instance) || flow.settled || (payload?.tokenSymbol && payload.tokenSymbol !== 'USDC')) return;
        flow.submitted = flow.settled = true;
        if (flow.mode === 'sandbox') {
          status.textContent = 'Sandbox settlement reported. Your Arc Mainnet balance is unaffected.';
          return;
        }
        status.textContent = flow.mode === 'mock'
          ? 'Simulated settlement. Refreshing your Arc Mainnet balance.'
          : 'The provider reported settlement. Refreshing your Arc Mainnet balance.';
        void Promise.resolve(refresh(flow.wallet)).catch(() => {});
      },
      onDepositNotCompleted({ code }) {
        if (!live(flow, instance) || flow.settled || code === flow.codes.SESSION_TIMEOUT) return;
        const message = flow.submitted
          ? 'Payment status is uncertain. Check with your provider before starting another purchase.'
          : code === flow.codes.CANCELED_BY_CUSTOMER ? 'The provider flow was closed.'
            : code === flow.codes.NO_PAYMENT_OPTIONS ? 'The provider has no payment options available for this purchase.'
              : code === flow.codes.CUSTOMER_PENDING_REVIEW ? 'The provider is reviewing your information.'
                : 'The provider could not complete the purchase.';
        finish(flow, message);
      },
    };
  }

  option.addEventListener('click', () => {
    const selected = wallet();
    if (!availability || !isCurrent(selected)) return;
    active = { mode: availability, wallet: selected, instance: 0, submitted: false };
    panel.hidden = false;
    confirmation.hidden = continueButton.hidden = false;
    preparePopup.hidden = availability !== 'local-mainnet';
    openPopup.hidden = true;
    continueButton.disabled = false;
    status.textContent = '';
    testNote.hidden = availability === 'production';
    testNote.textContent = availability === 'mock' ? 'Mock mode. No payments or transfers are made.'
      : availability === 'sandbox' ? 'Sandbox only. Testnet tokens do not affect your Arc Mainnet balance.'
        : availability === 'local-mainnet' ? 'Real Mainnet. For this check, stop before identity verification or payment.' : '';
    get('onramp-wallet-type').textContent = `${selected.type === 'circle' ? 'Circle Email Wallet' : 'External Web3 wallet'} · USDC · ${availability === 'sandbox' ? 'Arc sandbox' : 'Arc Mainnet'}`;
    get('onramp-address').textContent = selected.address;
    show();
  });

  async function start(launch) {
    const flow = active;
    if (!flow || !live(flow) || flow.controller || flow.widget || flow.submitted) return;
    flow.launch = launch;
    const controller = new AbortController();
    flow.controller = controller;
    preparePopup.hidden = openPopup.hidden = true;
    continueButton.disabled = true;
    status.textContent = 'Preparing your secure onramp session…';
    try {
      await verifyWallet(flow.wallet);
      const sdk = await import('@circle-fin/onramp-kit');
      if (!live(flow)) return;
      const session = sdk.parseOnrampSession(await window.termulWallet.session.createOnrampSession(flow.wallet, launch,
        AbortSignal.any([controller.signal, AbortSignal.timeout(22_000)])));
      if (!live(flow)) return;
      const expectedOrigin = baseFor(flow.mode);
      const url = new URL(session.widgetUrl);
      if (url.origin !== expectedOrigin || !Number.isFinite(Date.parse(session.expiresAt))
          || Date.parse(session.expiresAt) <= Date.now()
          || session.destinationWallet?.toLowerCase() !== flow.wallet.address.toLowerCase()) throw new Error('Invalid onramp session.');
      flow.kit = sdk.createOnrampKit({ widgetBaseUrl: expectedOrigin });
      flow.codes = sdk.ONRAMP_EVENT_CODES;
      confirmation.hidden = continueButton.hidden = true;
      if (launch === 'popup') {
        flow.popupSession = session;
        openPopup.hidden = false;
        status.textContent = 'Your session is ready. Open it in a new window.';
        openPopup.focus();
      } else {
        container.hidden = false;
        status.textContent = 'Opening the secure onramp widget…';
        flow.widget = flow.kit.mountIframe({ session, container, title: 'Circle Onramp', ...lifecycle(flow) });
      }
    } catch (failure) {
      if (live(flow)) {
        finish(flow, failure.status === 429 ? 'A session was requested recently. Wait a minute before trying again.'
          : failure.status === 401 || failure.status === 403 ? 'Verify the selected wallet or sign in again to continue.'
            : 'Could not open the onramp. Try again later.');
        if (launch === 'popup') preparePopup.hidden = false;
        else continueButton.hidden = false;
      }
    } finally {
      if (live(flow)) {
        flow.controller = undefined;
        continueButton.disabled = false;
      }
    }
  }

  continueButton.addEventListener('click', () => void start('iframe'));
  preparePopup.addEventListener('click', () => void start('popup'));
  openPopup.addEventListener('click', () => {
    const flow = active;
    if (!flow?.popupSession || !live(flow) || flow.widget) return;
    if (Date.parse(flow.popupSession.expiresAt) <= Date.now()) {
      flow.popupSession = undefined;
      openPopup.hidden = true;
      preparePopup.hidden = false;
      status.textContent = 'The session expired. Prepare a new window to continue.';
      return;
    }
    try {
      const result = flow.kit.openWindow({ session: flow.popupSession, ...lifecycle(flow) });
      if (result.status === 'blocked') {
        status.textContent = 'The window was blocked. Allow popups to open it, or go back.';
        return;
      }
      flow.widget = result.widget;
      flow.popupSession = undefined;
      openPopup.hidden = true;
      status.textContent = 'Continue in the secure onramp window.';
    } catch {
      flow.popupSession = undefined;
      openPopup.hidden = true;
      preparePopup.hidden = false;
      status.textContent = 'Could not open the secure window.';
    }
  });
  get('onramp-back').addEventListener('click', back);
  return { checkAvailability, reset };
}
