import { requestWithdrawal } from './withdrawal-request.js';
import { requestOnrampSession } from './onramp-request.js';
import { formatUnits, isAddressEqual, recoverMessageAddress } from 'viem';
import { circleLifiNetworks } from './circle-lifi-routes.js';
import { createWalletSession } from './wallet-session.js';
import { isInvoiceReadError } from './payment-result.js';
import { parseSiweMessage } from 'viem/siwe';
import { ARC_ANY_SWAP_TOKENS } from './swap-quote.js';
import { renderReceiptAssets } from './display-assets.js';
import { configureCircleAppearance, createCircleOnboarding, otpErrorText } from './circle-onboarding.js';
import { circleSwapStep, renderCircleSwapReview } from './circle-swap-review.js';

const prefix = '/__termul_circle';
const chainId = 5042;
const selectedId = 'circle-email';
const declined = () => Object.assign(new Error('Wallet approval was declined.'), { code: 4001 });
const ambiguous = () => Object.assign(new Error('The Circle submission outcome is ambiguous. Check the existing attempt before trying again.'), { code: 'CIRCLE_PENDING' });

export function createCircleWallet({ changed, sessionChanged, production = false, walletApiUrl, openWeb3 }) {
  const login = document.getElementById('circle-login-dialog');
  const reviewBox = document.getElementById('circle-review-dialog');
  const onboarding = createCircleOnboarding(login);
  const find = id => document.getElementById(id);
  const resendButton = find('circle-otp-resend');
  const submitButton = find('circle-email-form').querySelector('button[type="submit"]');
  let loginWork, otpFrame, setupStarted = false, reauthMode = false, otpBlockedUntil = 0;
  const otpCooldowns = new Map();
  const form = document.getElementById('circle-email-form');
  const continueButton = document.getElementById('circle-otp-continue');
  const initButton = document.getElementById('circle-initialize');
  const refreshButton = document.getElementById('circle-refresh');
  let sdk, appSettings, auth, otp, wallet, verifiedUntil, sequence = 0, sessionTimer, busy = false, authRequest, managed, arcSwap, arcAnyToken, transferRecovery;
  let selection;
  let persistent = false;
  let account, accountTimer, proofTimer, pendingLogout, signingOut = false, enrollment, enrolling;
  const logoutKey = 'termul.circle.logout-pending.v1';
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('termul.circle.account.v1') : null;
  const walletMessage = 'Your Termul account is still signed in. Verify your wallet to continue securely.';
  const readActions = new Set(['get_profile', 'get_invoices', 'get_payment_attempt']);
  const activeAccount = () => Boolean(account && !signingOut && selection);
  const logoutMarked = () => { try { return localStorage.getItem(logoutKey) === '1'; } catch { return false; } };
  const markLogout = value => {
    try { if (value) localStorage.setItem(logoutKey, '1'); else localStorage.removeItem(logoutKey); } catch { /* Cross-tab messaging still works. */ }
  };
  function updateAccount(result) {
    const previousProof = account?.verifiedUntil;
    const previousReady = account?.walletReauthRequired;
    account = { ...account, ...result };
    delete account.auth;
    clearTimeout(accountTimer);
    clearTimeout(proofTimer);
    accountTimer = setTimeout(() => void verifyAccountState(), Math.max(1000, account.expiresAt - Date.now()));
    if (account.verifiedUntil > Date.now()) {
      proofTimer = setTimeout(() => sessionChanged(), account.verifiedUntil - Date.now());
    }
    if (selection && (previousProof !== account.verifiedUntil || previousReady !== account.walletReauthRequired)) sessionChanged();
  }

  async function accountRequest(action, value = {}) {
    const generation = sequence;
    const response = await fetch(production ? '/api/termul-circle-login' : prefix + '/session', {
      method: 'POST', credentials: 'same-origin', headers: {
        'Content-Type': 'application/json', ...(account?.csrf && { 'X-Termul-CSRF': account.csrf }),
      }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ ...value, action }),
    });
    const result = await response.json();
    if (!response.ok) {
      if (generation === sequence && result.code === 'ACCOUNT_EXPIRED') clearSelection();
      if (generation === sequence && result.code === 'WALLET_REAUTH' && account) {
        auth = undefined;
        sdk?.setAuthentication({ userToken: '', encryptionKey: '' });
        updateAccount({ walletReauthRequired: true, walletReady: false });
      }
      throw Object.assign(new Error(result.error || 'Your Termul session is temporarily unavailable.'), { status: response.status, code: result.code });
    }
    return result;
  }

  async function verifyAccountState() {
    const snapshot = selection;
    if (!snapshot || !account || signingOut) return;
    try {
      const result = await accountRequest('account-restore');
      if (snapshot !== selection || signingOut) return;
      if (!result.wallet || result.wallet.id !== wallet.id || result.csrf !== account.csrf) clearSelection();
      else updateAccount(result);
    } catch {
      if (snapshot === selection && !signingOut) {
        if (account.expiresAt <= Date.now()) clearSelection();
        else accountTimer = setTimeout(() => void verifyAccountState(), 15_000);
      }
    }
  }

  async function ensureCredentials() {
    const snapshot = selection;
    const result = await accountRequest('account-credentials');
    await loadSdk();
    if (snapshot !== selection || !activeAccount()) throw new Error('The selected Circle wallet changed.');
    auth = result.auth;
    sdk.setAuthentication(auth);
    updateAccount(result);
    return auth;
  }
  let vaultQueue = Promise.resolve();
  const sessionRequest = (action, value) => {
    const operation = vaultQueue.then(async () => {
      const response = await fetch(production ? '/api/termul-circle-login' : prefix + '/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ action, ...value }), signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error('The local Circle session is unavailable.');
      return response.json();
    });
    vaultQueue = operation.catch(() => {});
    return operation;
  };

  async function request(action, input = {}, token = auth?.userToken, signal) {
    try {
      if (persistent && (action.startsWith('pilot-') || action.startsWith('swap-') || action.startsWith('bridge-') ||
        action.startsWith('lifi-'))) {
        if (!activeAccount()) throw new Error('Sign in to Termul again.');
        const { walletId, walletAddress, ...terms } = input;
        const operation = production && action.startsWith('pilot-') ? action.slice(6) : action;
        const snapshot = selection;
        const response = await fetch(production ? '/api/termul-circle-managed' : prefix + '/api', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(40_000),
          headers: { 'Content-Type': 'application/json', 'X-Termul-CSRF': account.csrf },
          body: JSON.stringify({ ...terms, action: operation }),
        });
        const result = await response.json();
        if (snapshot !== selection || !activeAccount()) throw new Error('The selected Circle wallet changed.');
        if (!response.ok) {
          if (result.code === 'ACCOUNT_EXPIRED') clearSelection();
          throw Object.assign(new Error(result.error), { status: response.status, code: result.code });
        }
        return result;
      }
      if (production && (action.startsWith('pilot-') || action.startsWith('swap-') || action.startsWith('bridge-') || action.startsWith('lifi-') || action === 'attempt-history')) {
        const { walletId, walletAddress, ...terms } = input;
        const operation = action === 'attempt-history' ? 'history' : action.startsWith('pilot-') ? action.slice(6) : action;
        return await hostedSession.requestManagedInvoice(operation, { ...terms, userToken: token });
      }
      const response = await fetch(production ? '/api/termul-circle-login' : prefix + '/api', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ ...input, action, ...(token ? { userToken: token } : {}) }),
        signal: AbortSignal.timeout(40_000),
      });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error || 'Circle Wallet is unavailable.'), {
        status: response.status, code: result.code, retryAfter: response.headers.get('Retry-After'),
      });
      return result;
    } catch (error) {
      if (!persistent && error.status === 401 && token && token === auth?.userToken) {
        if (error.message.startsWith('Circle session is invalid or expired')) signOut();
        else invalidate();
      }
      throw error;
    }
  }

  const hostedSession = production ? createWalletSession({
    getWallet: () => selection, url: walletApiUrl, origin: () => location.origin, onChange: sessionChanged,
    async circleSign({ wallet: selected, message, challengeToken }) {
      if (selected !== selection || !auth) throw new Error('The selected Circle wallet changed.');
      const modal = document.getElementById('account-dialog');
      if (modal.open) modal.close();
      const { challengeId } = await request('sign', { challengeToken, message });
      if (selected !== selection || !auth) throw new Error('The selected Circle wallet changed.');
      const { data } = await approve(challengeId);
      const signature = data?.signature;
      if (selected !== selection || !/^0x[0-9a-f]{130}$/i.test(signature) ||
        !isAddressEqual(await recoverMessageAddress({ message, signature }), selected.address)) {
        throw new Error('Wallet signature verification failed.');
      }
      return signature;
    },
  }) : undefined;

  function invalidate() {
    if (persistent) {
      if (account) updateAccount({ verifiedUntil: null });
      return;
    }
    if (hostedSession) return hostedSession.invalidate();
    const wasVerified = Boolean(verifiedUntil);
    clearTimeout(sessionTimer);
    verifiedUntil = 0;
    if (wasVerified) sessionChanged();
  }

  function clearSelection() {
    const wasSelected = Boolean(selection);
    sequence++;
    clearTimeout(sessionTimer);
    clearTimeout(accountTimer);
    clearTimeout(proofTimer);
    verifiedUntil = 0;
    auth = undefined;
    otp = undefined;
    otpFrame?.stop();
    otpFrame = undefined;
    enrollment = undefined;
    wallet = undefined;
    selection = undefined;
    account = undefined;
    authRequest = undefined;
    signingOut = false;
    sdk?.setAuthentication({ userToken: '', encryptionKey: '' });
    sdk?.updateConfigs({ appSettings });
    if (persistent) document.getElementById('sdkIframe')?.remove();
    if (wasSelected) changed();
  }

  function freezeAccount() {
    signingOut = true;
    sequence++;
    auth = undefined;
    otp = undefined;
    enrollment = undefined;
    sdk?.setAuthentication({ userToken: '', encryptionKey: '' });
    sdk?.updateConfigs({ appSettings });
    document.getElementById('sdkIframe')?.remove();
    sessionChanged();
  }

  function signOut() {
    if (!persistent) {
      const token = auth?.userToken;
      hostedSession?.invalidate();
      clearSelection();
      void sessionRequest('forget').catch(() => {});
      if (!production && token) void request('logout', {}, token).catch(() => {});
      return;
    }
    if (pendingLogout) return pendingLogout;
    markLogout(true);
    freezeAccount();
    channel?.postMessage('logout-pending');
    pendingLogout = (async () => {
      try {
        await enrolling?.catch(() => {});
        if (!account?.csrf) account = await accountRequest('account-restore');
        await accountRequest('account-logout');
        markLogout(false);
        clearSelection();
        channel?.postMessage('logout');
      } catch {
        throw new Error('Termul could not confirm sign-out. Try signing out again.');
      } finally {
        pendingLogout = undefined;
      }
    })();
    return pendingLogout;
  }

  window.addEventListener('storage', event => {
    if (event.key === logoutKey && event.newValue === '1' && persistent && account && !signingOut) freezeAccount();
  });

  if (channel) channel.onmessage = ({ data }) => {
    if (!persistent || !account) return;
    if (data === 'logout-pending' && !signingOut) freezeAccount();
    if (data === 'logout') clearSelection();
    if (data === 'account-updated') void verifyAccountState();
  };

  const ownsSession = () => persistent ? Boolean(activeAccount() && account.verifiedUntil > Date.now()) :
    hostedSession ? hostedSession.isAuthenticated() : Boolean(selection && verifiedUntil > Date.now());
  function setLocalProof(until) {
    if (!Number.isFinite(until) || until <= Date.now() || until > Date.now() + 5 * 60_000) return;
    verifiedUntil = until;
    clearTimeout(sessionTimer);
    sessionTimer = setTimeout(invalidate, verifiedUntil - Date.now());
    sessionChanged();
  }
  async function useWallet(result, { restored = false } = {}) {
    if (persistent && !restored) {
      const generation = sequence;
      const pending = accountRequest('account-login', enrollment);
      enrolling = pending;
      let record;
      try { record = await pending; }
      finally { if (enrolling === pending) enrolling = undefined; }
      if (generation !== sequence || signingOut) return;
      enrollment = undefined;
      updateAccount(record);
      channel?.postMessage('account-updated');
      result = record.wallet;
      if (selection && wallet?.id === result.id) {
        login.close();
        sessionChanged();
        return;
      }
    }
    if (!result || result.blockchain !== 'ARC' || result.accountType !== 'EOA') throw new Error('An Arc EOA is required.');
    wallet = result;
    selection = {
      address: result.address, chainId, connectorId: selectedId, revision: ++sequence,
      type: 'circle', capabilities: Object.freeze({ invoice: managed === true, arcSwap: arcSwap === true,
        arcAnyToken: arcSwap === true && arcAnyToken === true, transferRecovery, exchange: false, injectedProvider: false }),
    };
    if (!persistent && !restored) void sessionRequest('remember', auth).catch(() => {});
    changed();
    if (!restored && setupStarted && !reauthMode) {
      refreshButton.hidden = true;
      find('circle-ready-address').textContent = result.address.slice(0, 8) + '…' + result.address.slice(-6);
      onboarding.screen('ready');
      onboarding.show();
    } else login.close();
  }

  async function refresh() {
    const generation = sequence;
    if (persistent && account && enrollment) return useWallet(wallet);
    const state = await request('initialization-status');
    if (generation !== sequence) return;
    if (state.wallet) return useWallet(state.wallet);
    const resume = state.state === 'pending' && state.resumable === true;
    const canInitialize = state.state === 'retry' || resume;
    initButton.hidden = !canInitialize;
    initButton.textContent = resume ? 'Continue wallet setup' : 'Set up wallet';
    refreshButton.hidden = canInitialize || state.state === 'disabled';
    find('circle-setup-benefits').hidden = state.state !== 'retry' || state.priorAttempt === true;
    if (state.state === 'disabled') {
      onboarding.screen('setup', { title: 'Wallet unavailable', description: 'This account has no Arc Mainnet wallet. Wallet setup is unavailable here.' });
    } else if (resume) {
      onboarding.screen('setup', { title: 'Continue wallet setup', description: 'Finish your existing wallet setup in Circle.' });
    } else if (!canInitialize) {
      onboarding.screen('setup', { title: 'Checking your wallet', description: 'Circle is preparing your wallet. Check its status in a moment.' });
    } else onboarding.screen('setup');
  }

  function showVerification(email) {
    find('circle-otp-email').textContent = email;
    find('circle-otp-email').hidden = false;
    refreshButton.hidden = true;
    continueButton.hidden = false;
    onboarding.screen('verify');
    onboarding.cooldown(Math.max(otpBlockedUntil, otpCooldowns.get(email.toLowerCase()) ?? 0));
  }

  function startOtp() {
    if (!otp || otp.expired || otpFrame || busy || otpBlockedUntil > Date.now()) return;
    const generation = sequence;
    const handoff = otp;
    login.close();
    const frame = {};
    otpFrame = frame;
    frame.stop = watchClosedFrame(() => {
      if (otpFrame === frame) otpFrame = undefined;
      if (generation === sequence && otp === handoff) onboarding.show();
    }, { waitForDismissal: true });
    sdk.updateConfigs({ appSettings, loginConfigs: {
      deviceToken: otp.deviceToken, deviceEncryptionKey: otp.deviceEncryptionKey, otpToken: otp.otpToken, email: { email: otp.email },
    } }, (error, result) => {
      if (generation !== sequence || otp !== handoff || otpFrame !== frame) return;
      if (error || !result?.userToken || !result.encryptionKey) {
        const { text, expired, wait } = otpErrorText(error);
        onboarding.notice(text, true);
        if (expired) { handoff.expired = true; continueButton.hidden = true; }
        if (wait) {
          otpBlockedUntil = Date.now() + wait;
          continueButton.hidden = true;
          onboarding.cooldown(otpBlockedUntil);
        }
        return;
      }
      frame.stop();
      otpFrame = undefined;
      const pending = loginWork;
      auth = { userToken: result.userToken, encryptionKey: result.encryptionKey };
      if (persistent) enrollment = { ...auth, refreshToken: result.refreshToken, deviceId: handoff.deviceId };
      otp = undefined;
      sdk.updateConfigs({ appSettings });
      sdk.setAuthentication(auth);
      void Promise.resolve(pending).then(() => {
        if (generation !== sequence) return;
        onboarding.screen('verify', { title: 'Checking your wallet', description: 'We’re looking for your Arc Mainnet wallet.' });
        find('circle-otp-email').hidden = true;
        continueButton.hidden = true;
        find('circle-otp-resend').hidden = true;
        find('circle-otp-change').hidden = true;
        refreshButton.hidden = false;
        onboarding.show();
        return runLogin(refresh, 'Checking wallet…', refreshButton);
      });
    });
    try { sdk.verifyOtp(); }
    catch {
      frame.stop();
      otpFrame = undefined;
      onboarding.notice('Circle verification could not open. Try again.', true);
      onboarding.show();
    }
  }

  function runLogin(work, loading, button) {
    if (busy) return loginWork;
    const generation = sequence;
    busy = true;
    onboarding.setBusy(loading, button);
    loginWork = Promise.resolve().then(work).catch(() => {
      if (generation !== sequence) return;
      onboarding.notice('We couldn’t finish this step. Check your connection and try again.', true);
      onboarding.show();
    }).finally(() => {
      busy = false;
      loginWork = undefined;
      onboarding.setBusy();
    });
    return loginWork;
  }

  async function sendOtp(email, previous = otp, { native = false, resend = false } = {}) {
    if (busy) return;
    const emailKey = email.toLowerCase();
    if (Math.max(otpCooldowns.get(emailKey) ?? 0, otpBlockedUntil) > Date.now()) {
      onboarding.notice('Wait before requesting another code.', true);
      return;
    }
    let next;
    await runLogin(async () => {
      const generation = sequence;
      try {
        await loadSdk();
        const deviceId = previous?.deviceId ?? await sdk.getDeviceId();
        const result = await request('otp', { email, deviceId });
        if (generation !== sequence || otp !== previous) return;
        next = { ...result, email, deviceId };
        otp = next;
        if (!production) otpCooldowns.set(emailKey, Date.now() + 30_000);
        showVerification(email);
        onboarding.notice(resend ? 'A new code is on its way. Use the latest email.' : '');
      } catch (error) {
        if (generation !== sequence || otp !== previous) return;
        if (error.status === 429 || Number(error.code) === 155142) {
          const headerWait = /^\d+$/.test(error.retryAfter ?? '') ? Number(error.retryAfter) * 1000
            : Math.max(0, Date.parse(error.retryAfter) - Date.now()) || 0;
          const wait = Number(error.code) === 155142 ? 3_600_000
            : headerWait || (!production && error.message === 'Wait 30 seconds between OTP emails.' ? 30_000 : 0);
          if (wait > 0) {
            const until = Date.now() + wait;
            otpCooldowns.set(emailKey, until);
            onboarding.cooldown(until);
          }
          onboarding.notice('Too many code requests. Wait and try again.', true);
        } else if (error.status === 403) {
          onboarding.notice('Email sign-in is unavailable for this address.', true);
        } else onboarding.notice('We couldn’t send a code. Check your connection and try again.', true);
      }
    }, 'Sending code…', resend ? resendButton : submitButton);
    if (native && next && otp === next) {
      otpFrame?.stop();
      otpFrame = undefined;
      startOtp();
    }
  }

  function watchClosedFrame(closed, { waitForDismissal = false } = {}) {
    let iframe;
    const observer = new MutationObserver(() => {
      iframe ??= document.getElementById('sdkIframe');
      if (iframe && !iframe.isConnected) stop(true);
    });
    const timer = setTimeout(() => {
      if (!waitForDismissal || !iframe?.isConnected) stop(true);
    }, 120_000);
    function stop(cancelled = false) {
      observer.disconnect();
      clearTimeout(timer);
      if (cancelled) closed();
    }
    observer.observe(document.body, { childList: true });
    queueMicrotask(() => { iframe ??= document.getElementById('sdkIframe'); });
    return stop;
  }

  async function approve(challengeId, guard = false) {
    if (persistent && guard) {
      const previous = auth?.userToken;
      const checked = await ensureCredentials();
      if (checked.userToken !== previous || !ownsSession()) throw new Error(walletMessage);
    }
    return new Promise((resolve, reject) => {
      const feedback = document.getElementById('transaction-dialog');
      const restore = feedback.open;
      const activeSelection = selection;
      if (restore) feedback.close();
      const stop = watchClosedFrame(() => { resumeFeedback(); reject(ambiguous()); });
      function resumeFeedback() {
        if (restore && activeSelection === selection && !feedback.open) feedback.showModal();
      }
      try {
        sdk.execute(challengeId, (error, result) => {
          stop();
          resumeFeedback();
          if (error?.code === 155701) reject(declined());
          else if (error || result?.status !== 'COMPLETE') reject(ambiguous());
          else resolve(result);
        });
      } catch (error) { stop(); resumeFeedback(); reject(error); }
    });
  }

  const setEmailScreen = () => {
    otp = undefined;
    refreshButton.hidden = true;
    resendButton.hidden = false;
    find('circle-otp-change').hidden = false;
    find('circle-connect-web3').hidden = reauthMode;
    onboarding.emailValidation();
    onboarding.screen('email', reauthMode ? { title: 'Verify your wallet', description: 'Enter the email address you use for this wallet.' } : {});
  };
  onboarding.email.addEventListener('input', () => {
    onboarding.emailValidation();
    onboarding.notice();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    const email = onboarding.email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !onboarding.email.validity.valid) {
      onboarding.emailValidation(email ? 'Enter a valid email address.' : 'Enter your email address.');
      onboarding.email.focus();
      return;
    }
    void sendOtp(email);
  });
  continueButton.addEventListener('click', startOtp);
  resendButton.addEventListener('click', () => {
    if (otp) void sendOtp(otp.email, otp, { resend: true });
  });
  find('circle-otp-change').addEventListener('click', setEmailScreen);
  find('circle-start-reauth').addEventListener('click', setEmailScreen);
  find('circle-connect-web3').addEventListener('click', () => { login.close(); openWeb3(); });
  find('circle-open-dashboard').addEventListener('click', () => {
    login.close();
    window.arusPayApi?.navigate('dashboard');
    document.querySelector('#workspace [data-wallet-menu]:not(.hidden)')?.focus();
  });
  find('circle-copy-address').addEventListener('click', async () => {
    if (!wallet) return;
    try {
      await navigator.clipboard.writeText(wallet.address);
      onboarding.notice('Wallet address copied.');
    } catch {
      onboarding.notice('Couldn’t copy the address. You can copy it from Wallet account.', true);
    }
  });
  refreshButton.addEventListener('click', () => void runLogin(refresh, 'Checking wallet…', refreshButton));
  initButton.addEventListener('click', () => void runLogin(async () => {
    const generation = sequence;
    setupStarted = true;
    const result = await request('initialize');
    if (generation !== sequence) return;
    if (result.wallet) return useWallet(result.wallet);
    let dismissed = false;
    if (result.challengeId) {
      login.close();
      try { await approve(result.challengeId); } catch { dismissed = true; }
    }
    if (generation !== sequence) return;
    onboarding.show();
    initButton.hidden = true;
    refreshButton.hidden = false;
    await refresh();
    if (dismissed && !selection) onboarding.notice('Setup was interrupted. You can check its status or continue when you’re ready.');
  }, 'Opening Circle…', initButton));

  async function authenticatePersistent({ fresh = false } = {}) {
    if (!activeAccount()) throw new Error('Sign in to Termul again.');
    if (authRequest) return authRequest;
    const selected = selection;
    const pending = (async () => {
      try {
        await ensureCredentials();
        if (ownsSession() && (!fresh || Date.now() - (account.verifiedUntil - 86_400_000) < 5 * 60_000)) return;
        const challenge = await accountRequest('account-sign');
        if (selected !== selection || !activeAccount()) throw new Error('The selected Circle wallet changed.');
        const parsed = parseSiweMessage(challenge.message);
        if (parsed.domain !== location.host || parsed.uri !== location.origin || parsed.chainId !== chainId ||
          parsed.version !== '1' || !parsed.nonce || !parsed.address || !isAddressEqual(parsed.address, selected.address)) {
          throw new Error('The wallet challenge changed.');
        }
        auth = challenge.auth;
        sdk.setAuthentication(auth);
        const modal = document.getElementById('account-dialog');
        if (modal.open) modal.close();
        const { data } = await approve(challenge.challengeId);
        if (selected !== selection || !activeAccount()) throw new Error('The selected Circle wallet changed.');
        const result = await accountRequest('account-verify', { nonceId: challenge.nonceId, message: challenge.message, signature: data?.signature });
        if (selected === selection && activeAccount()) updateAccount(result);
      } catch (error) {
        if (error.code === 'WALLET_REAUTH' && selected === selection) {
          await openLogin(true);
        }
        throw error;
      }
    })();
    authRequest = pending;
    try { await pending; } finally { if (authRequest === pending) authRequest = undefined; }
  }

  async function authenticate(options) {
    if (persistent) return authenticatePersistent(options);
    if (hostedSession) return hostedSession.authenticate(options);
    if (ownsSession()) return;
    if (authRequest) return authRequest;
    const snapshot = selection;
    if (!snapshot) throw new Error('Choose the Circle wallet first.');
    const active = () => snapshot === selection && Boolean(auth);
    const pending = (async () => {
      const { message: text, challengeId } = await request('sign');
      const parsed = parseSiweMessage(text);
      if (!active() || parsed.domain !== location.host || parsed.uri !== location.origin
        || parsed.chainId !== chainId || parsed.version !== '1' || !parsed.nonce
        || !parsed.address || !isAddressEqual(parsed.address, snapshot.address)
        || !(parsed.expirationTime?.getTime() > Date.now())) throw new Error('The wallet challenge changed.');
      const modal = document.getElementById('account-dialog');
      if (modal.open) modal.close();
      const { data } = await approve(challengeId);
      const signature = data?.signature;
      if (!active() || !/^0x[0-9a-f]{130}$/i.test(signature) ||
        !isAddressEqual(await recoverMessageAddress({ message: text, signature }), snapshot.address)) {
        throw new Error('Wallet signature verification failed.');
      }
      const result = await request('verify-signature', { message: text, signature, challengeId });
      if (!active() || result.verified !== true) throw new Error('The wallet session changed.');
      setLocalProof(result.verifiedUntil);
      if (!ownsSession()) throw new Error('The local wallet verification expired.');
    })();
    authRequest = pending;
    try { await pending; } finally { if (authRequest === pending) authRequest = undefined; }
  }

  function chooseReview(review, notice = '', swap = false) {
    const assets = review.assets ?? (swap ? [ARC_ANY_SWAP_TOKENS[review.from], ARC_ANY_SWAP_TOKENS[review.to]].filter(Boolean) : []);
    renderReceiptAssets(document.getElementById('circle-review-assets'),
      review.phase === 'approval' ? assets.slice(0, 1) : assets);
    const heading = document.getElementById('circle-review-title');
    heading.textContent = swap ? 'Review ' + (notice && review.phase === 'swap' ? 'updated swap' : circleSwapStep(review).toLowerCase())
      : notice ? 'Review updated Circle fees' : 'Review Circle transaction';
    const status = document.getElementById('circle-review-notice');
    status.textContent = notice;
    status.hidden = !notice;
    const summary = document.getElementById('circle-swap-review-terms');
    const legacy = document.getElementById('circle-review-details');
    summary.hidden = !swap;
    legacy.hidden = swap;
    if (swap) renderCircleSwapReview(summary, review);
    else legacy.textContent =
      review.tool && review.fromChain ? `LI.FI · ${circleLifiNetworks[review.fromChain]} → ${circleLifiNetworks[review.toChain]}
${review.phase === 'transfer' ? 'Send ' + formatUnits(BigInt(review.amount), 6) + ' USDC' :
    'Set router allowance to ' + formatUnits(BigInt(review.allowance), 6) + ' USDC'}
Recipient ${review.recipient}
Minimum received ${formatUnits(BigInt(review.minimum), 6)} USDC
Termul fee ${formatUnits(BigInt(review.integratorFee), 6)} USDC · LI.FI fee ${formatUnits(BigInt(review.lifiFee), 6)} USDC
Bridge fee ${formatUnits(BigInt(review.bridgeFee), 6)} USDC
Execution gas cap ${review.networkFee} ${review.gasToken} · L2 data charges can be additional
Target ${review.target}
Calldata hash ${review.calldataHash}` :
      review.token === 'USDC' && review.to === 'Base' ? `Arc → Base · CCTP Standard Transfer
${review.phase === 'burn' ? 'Burn ' + formatUnits(BigInt(review.amount), 6) + ' USDC for delivery on Base' :
    'Set TokenMessenger allowance to ' + formatUnits(BigInt(review.allowance), 6) + ' USDC'}
Recipient ${review.recipient}
Minimum received ${formatUnits(BigInt(review.minimum), 6)} USDC
Maximum CCTP fee ${formatUnits(BigInt(review.maxFee), 6)} USDC
Maximum Arc network fee for this step ${review.networkFee} USDC
Target ${review.target}
Calldata hash ${review.calldataHash}` :
      `Arc Mainnet (5042) · ${review.walletAddress}\nMerchant ${review.merchant}\nContract ${review.contract}\nInvoice ${review.invoiceId}\n` +
      `Invoice amount ${review.invoiceAmountUsdc} USDC\nAttached value ${review.valueUsdc} USDC\n` +
      `Maximum network fee ${review.maxCostUsdc} USDC\nGas limit ${review.gasLimit}\n` +
      `Fee cap ${review.maxFeePerGas} base units/gas · Maximum tip ${review.priorityFeePerGas}\n` +
      `Review expires ${new Date(review.reviewExpiresAt).toLocaleTimeString()}\nCalldata hash ${review.calldataHash}`;
    return new Promise(resolve => {
      reviewBox.returnValue = '';
      reviewBox.addEventListener('close', () => resolve(reviewBox.returnValue === 'continue'), { once: true });
      reviewBox.showModal();
    });
  }

  let configRequest, sdkRequest;
  async function loadConfig() {
    configRequest ??= (async () => {
      const config = await (await fetch(production ? '/api/termul-circle-login' : prefix + '/config', { cache: 'no-store' })).json();
      if (!config.appId) throw new Error('Circle Email Login is unavailable.');
      persistent = config.persistentAccounts === true;
      managed = config.managed;
      arcSwap = config.arcSwap;
      arcAnyToken = config.arcAnyToken;
      transferRecovery = production && config.transferRecovery === true;
      appSettings = { appId: config.appId };
    })().catch(error => { configRequest = undefined; throw error; });
    return configRequest;
  }

  async function loadSdk() {
    sdkRequest ??= initializeSdk().catch(error => { sdkRequest = undefined; throw error; });
    return sdkRequest;
  }

  async function initializeSdk() {
    await loadConfig();
    const { W3SSdk } = await import(/* @vite-ignore */ (production ? '/assets/termul-circle-sdk.js' : prefix + '/sdk.js'));
    sdk = new W3SSdk({ appSettings });
    configureCircleAppearance(sdk);
    sdk.setOnResendOtpEmail(() => {
      if (otp) void sendOtp(otp.email, otp, { native: true, resend: true });
    });
  }

  async function managedRoute(kind, action) {
    const selected = selection;
    if (!selected?.capabilities.transferRecovery || !['poll', 'status', 'history', 'close'].includes(action)) {
      throw new Error('New Circle transactions are available on Arc Mainnet only.');
    }
    if (action === 'poll' && !(persistent ? activeAccount() : ownsSession())) return null;
    if (action === 'close' || (!persistent && action !== 'poll')) await authenticate({ fresh: action === 'close' });
    if (selected !== selection) throw new Error('The selected wallet changed.');
    const result = await request(kind + '-' + (action === 'poll' ? 'status' : action));
    if (selected !== selection) throw new Error('The selected wallet changed.');
    return result;
  }


  async function openLogin(reauthenticate = false) {
    if (login.open || busy || otpFrame) return;
    reauthMode = reauthenticate;
    setupStarted = false;
    onboarding.email.value = '';
    setEmailScreen();
    if (reauthenticate) onboarding.screen('reauth');
    if (persistent && signingOut) {
      try { await signOut(); } catch (error) {
        onboarding.show();
        onboarding.notice(error.message, true);
        return;
      }
    }
    if (!reauthenticate && !persistent) signOut();
    if (reauthenticate) find('account-dialog').close();
    onboarding.show();
  }

  return {
    selection: () => selection,
    onboardingOpen: () => login.open || busy || Boolean(otpFrame),
    signOut,
    async open() {
      await loadConfig().catch(() => {});
      if (persistent) {
        try {
          const result = await accountRequest('account-restore');
          if (result.wallet) {
            updateAccount(result);
            if (logoutMarked()) await signOut();
            else if (!selection) return useWallet(result.wallet, { restored: true });
          }
        } catch (error) {
          if (signingOut) {
            onboarding.show();
            onboarding.notice(error.message, true);
            return;
          }
        }
      }
      await openLogin(Boolean(account));
    },
    touch() {
      const snapshot = selection;
      if (!persistent || !activeAccount()) return;
      void accountRequest('account-touch').then(result => {
        if (snapshot === selection && activeAccount()) updateAccount({ expiresAt: Math.max(account.expiresAt, result.expiresAt) });
      }).catch(() => {});
    },
    async restore(canRestore) {
      const generation = sequence;
      try {
        await loadConfig();
        if (persistent) {
          const restored = await accountRequest('account-restore');
          if (!restored.wallet || !canRestore() || generation !== sequence) return;
          updateAccount(restored);
          if (logoutMarked()) {
            await signOut();
            return;
          }
          await useWallet(restored.wallet, { restored: true });
          return;
        }
        const restored = await sessionRequest('restore');
        if (!restored?.wallet || !restored.auth || !canRestore() || generation !== sequence) return;
        await loadSdk();
        if (!canRestore() || generation !== sequence) return;
        sdk.setAuthentication(restored.auth);
        auth = restored.auth;
        await useWallet(restored.wallet, { restored: true });
        if (hostedSession) await hostedSession.restore();
        else setLocalProof(restored.verifiedUntil);
      } catch { /* Email login remains available. */ }
    },
    session: {
      authenticate, invalidate, isAuthenticated: ownsSession,
      hasAccountAccess: () => persistent ? activeAccount() : ownsSession(),
      walletReauthenticationRequired: () => persistent && account?.walletReauthRequired === true,
      async withdrawal(expected, input, active = () => true) {
        const check = () => {
          if (!persistent || !activeAccount() || !account.csrf || selection !== expected || !active()) {
            throw new Error('The selected wallet changed. Check withdrawal history.');
          }
        };
        check();
        if (input.action === 'begin') await authenticate({ fresh: true });
        if (['max', 'review'].includes(input.action)) await ensureCredentials();
        check();
        const result = await requestWithdrawal(input, { 'X-Termul-CSRF': account.csrf });
        check();
        if (input.action === 'begin' && result.challengeId) {
          try { await approve(result.challengeId, true); } catch { /* Reconcile the existing challenge. */ }
          check();
        }
        return result;
      },
      async createOnrampSession(expected, launch, signal) {
        const snapshot = selection;
        if (!persistent || !activeAccount() || !account.csrf || snapshot !== expected) {
          throw Object.assign(new Error('Sign in to the selected Termul account.'), { status: 401 });
        }
        const result = await requestOnrampSession(snapshot, launch, 'X-Termul-CSRF', account.csrf, signal);
        if (snapshot !== selection || !activeAccount()) throw new Error('The selected wallet changed.');
        return result;
      },
      async request(metadataAction, payload, expectedAddress) {
        if (persistent) {
          const snapshot = selection;
          if (!activeAccount() || (expectedAddress && !isAddressEqual(expectedAddress, snapshot.address))) {
            throw new Error('Sign in to the selected Termul account.');
          }
          const read = readActions.has(metadataAction);
          const result = await accountRequest(read ? 'account-read' : 'account-metadata',
            { [read ? 'query' : 'operation']: metadataAction, terms: payload });
          if (snapshot !== selection || !activeAccount()) throw new Error('The selected Circle wallet changed.');
          return result;
        }
        if (hostedSession) return hostedSession.request(metadataAction, payload, expectedAddress);
        const snapshot = selection;
        if (!ownsSession() || (expectedAddress && !isAddressEqual(expectedAddress, snapshot.address))) {
          throw new Error('Verify ownership of the selected Circle wallet.');
        }
        const result = await request('local-metadata', { ...payload, metadataAction });
        if (snapshot !== selection) throw new Error('The wallet session changed.');
        return result;
      },
    },
    async history() {
      const selected = selection;
      if (persistent) {
        if (!activeAccount()) return [];
        const result = await accountRequest('account-read', { query: 'history' });
        return selected === selection && activeAccount() ? result.attempts : [];
      }
      if (!selected || !wallet || (production && !ownsSession())) return [];
      const result = await request('attempt-history', { walletId: wallet.id, walletAddress: selected.address });
      return selected === selection ? result.attempts : [];
    },
    bridge: action => managedRoute('bridge', action),
    lifi: action => managedRoute('lifi', action),
    async swapStatus() {
      const selected = selection;
      if (!selected || !wallet || (production && !ownsSession())) return null;
      const result = await request('swap-status', { walletId: wallet.id, walletAddress: selected.address });
      if (selected !== selection) throw new Error('The selected wallet changed.');
      return result.attempt;
    },
    async previewArcSwap(selected, input, signal) {
      if (!persistent || !activeAccount() || selected !== selection || !selected.capabilities.arcSwap ||
          (input.anyToken && !selected.capabilities.arcAnyToken)) throw new Error('Circle quotes are unavailable.');
      const { quote } = await request('swap-preview', input, undefined, signal);
      return quote;
    },
    async sendArcSwap(selected, input, { reviewed, submitted, active = () => true, notice = '' } = {}) {
      if (selected !== selection || !selected.capabilities.arcSwap) throw new Error('Circle Arc swaps are unavailable.');
      if (input.anyToken && !selected.capabilities.arcAnyToken) throw new Error('Circle Any Token swaps are unavailable.');
      await authenticate({ fresh: true });
      const checkSelection = () => {
        if (selected !== selection || !ownsSession()) throw new Error('The selected wallet session changed.');
        if (!active()) throw declined();
      };
      checkSelection();
      const identity = { walletId: wallet.id, walletAddress: selected.address };
      let result;
      for (let retry = 0; ; retry++) {
        const { enabled, review } = await request('swap-review', { ...identity, ...input });
        checkSelection();
        if (!enabled) throw new Error('Circle Arc swaps are unavailable.');
        reviewed?.(review);
        if (!await chooseReview(review, notice, true)) throw declined();
        checkSelection();
        try {
          if (Date.now() >= review.reviewExpiresAt) {
            throw Object.assign(new Error('The quote expired. Review fresh terms.'), { status: 409, code: 'CIRCLE_SWAP_REVIEW_EXPIRED' });
          }
          result = await request('swap-execute', { ...identity, reviewId: review.reviewId, confirmed: true });
          break;
        } catch (error) {
          if (!retry && ['CIRCLE_SWAP_REVIEW_EXPIRED', 'CIRCLE_SWAP_FEE_CHANGED'].includes(error.code)) {
            notice = 'The previous terms expired or changed. Review and confirm these fresh terms.';
            continue;
          }
          if (error.status >= 400 && error.status < 500) throw error;
          throw ambiguous();
        }
      }
      if (selected === selection) submitted?.(result.attempt);
      if (result.challengeId && selected === selection) {
        try { await approve(result.challengeId, true); } catch { /* Reconcile the same submission. */ }
      }
      if (selected !== selection) throw ambiguous();
      try { return (await this.swapStatus()) ?? result.attempt; }
      catch {
        if (result.attempt) return result.attempt;
        throw ambiguous();
      }
    },
    async status({ manual = false } = {}) {
      if (persistent && manual) await authenticate();
      if (!wallet || !selection) throw new Error('Sign in to check a Circle attempt.');
      if (production && !ownsSession()) return null;
      const snapshot = selection;
      const result = await request('pilot-status', { walletId: wallet.id, walletAddress: wallet.address });
      if (snapshot !== selection) throw new Error('The selected wallet changed.');
      return result.attempt;
    },
    async sendInvoice(selected, operation, { submitted } = {}) {
      if (selected !== selection || !selected.capabilities.invoice) throw new Error('Managed invoice execution is unavailable.');
      await authenticate({ fresh: true });
      if (selected !== selection || !ownsSession()) throw new Error('The selected wallet session changed.');
      const identity = { walletId: wallet.id, walletAddress: selected.address };
      const terms = { ...identity, ...operation };
      let review, notice;
      let result;
      for (;;) {
        const next = await request('pilot-review', terms);
        if (!next.enabled || selected !== selection) throw new Error('Managed invoice execution is unavailable.');
        if (review && (next.review.calldataHash !== review.calldataHash || next.review.valueUsdc !== review.valueUsdc)) {
          throw new Error('The invoice terms changed. Return to the invoice before reviewing again.');
        }
        review = next.review;
        if (!await chooseReview(review, notice)) throw declined();
        if (selected !== selection || !ownsSession()) throw new Error('The selected wallet session changed.');
        try {
          result = await request('pilot-execute', { ...identity, reviewId: review.reviewId, confirmed: true });
          break;
        } catch (error) {
          if (error.status === 409 && !notice && ['CIRCLE_FEE_REVIEW_STALE', 'CIRCLE_FEE_REVIEW_EXPIRED'].includes(error.code)) {
            notice = error.message;
            continue;
          }
          if ((error.status >= 400 && error.status < 500) || isInvoiceReadError(error)) throw error;
          submitted?.(null);
          throw ambiguous();
        }
      }
      if (result.attempt) submitted?.(null);
      if (!result.challengeId || selected !== selection) throw ambiguous();
      try { await approve(result.challengeId, true); } catch { /* The journal and Arc determine the outcome. */ }
      for (let check = 0; check < 5 && selected === selection; check++) {
        const attempt = await this.status().catch(() => null);
        if (attempt?.invoiceId === review.invoiceId && ['verified', 'reverted'].includes(attempt.status)) {
          submitted?.(attempt.transactionHash);
          return attempt.transactionHash;
        }
        if (attempt?.invoiceId === review.invoiceId && ['rejected', 'expired'].includes(attempt.status)) throw declined();
        await new Promise(resolve => setTimeout(resolve, 1_200));
      }
      throw ambiguous();
    },
  };
}
