const steps = {
  email: ['Welcome to Termul', 'Your business payments, without borders.'],
  verify: ['Check your inbox', 'Enter the verification code sent to your email.'],
  setup: ['Set up your wallet', 'Create your secure wallet on Arc Mainnet.'],
  ready: ['You’re all set', 'Your wallet is ready. Start managing your business payments.'],
  reauth: ['Verify your wallet', 'Your Termul account is still signed in. Verify your wallet to continue securely.'],
};

export function createCircleOnboarding(dialog) {
  const find = id => document.getElementById(id);
  const heading = find('circle-login-title');
  const summary = find('circle-login-description');
  const status = find('circle-login-status');
  const email = find('circle-email');
  const emailError = find('circle-email-error');
  const resend = find('circle-otp-resend');
  const submit = find('circle-email-form').querySelector('button[type="submit"]');
  const sections = [...dialog.querySelectorAll('[data-circle-step]')];
  const buttons = [...dialog.querySelectorAll('button')];
  let step, busy = false, resendUntil = 0, resendTimer;

  function notice(text = '', error = false) {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  }
  function updateResend() {
    clearTimeout(resendTimer);
    const wait = Math.max(0, Math.ceil((resendUntil - Date.now()) / 1000));
    resend.disabled = busy || wait > 0;
    resend.textContent = wait ? 'Resend in ' + (wait < 60 ? wait + 's' : Math.ceil(wait / 60) + 'm') : 'Resend code';
    if (wait && dialog.open && step === 'verify') resendTimer = setTimeout(updateResend, wait < 60 ? 1000 : 5000);
  }
  function focus() { (step === 'email' && !email.disabled ? email : heading).focus(); }
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => clearTimeout(resendTimer));

  return {
    email, notice,
    screen(next, { title, description, focusStep = true } = {}) {
      step = next;
      dialog.dataset.step = next;
      heading.textContent = title ?? steps[next][0];
      summary.textContent = description ?? steps[next][1];
      sections.forEach(section => { section.hidden = section.dataset.circleStep !== next; });
      notice();
      updateResend();
      if (dialog.open && focusStep) focus();
    },
    show() {
      if (dialog.open) return;
      dialog.showModal();
      updateResend();
      focus();
    },
    emailValidation(text = '') {
      emailError.textContent = text;
      if (text) email.setAttribute('aria-invalid', 'true');
      else email.removeAttribute('aria-invalid');
    },
    setBusy(text = '', button = submit) {
      busy = Boolean(text);
      for (const control of buttons) control.disabled = busy;
      email.readOnly = busy;
      for (const control of [submit, find('circle-initialize'), find('circle-refresh'), resend]) {
        if (control.dataset.idleLabel) {
          if (control.textContent === control.dataset.loadingLabel) control.textContent = control.dataset.idleLabel;
          delete control.dataset.idleLabel;
          delete control.dataset.loadingLabel;
          control.removeAttribute('aria-busy');
        }
      }
      if (busy) {
        button.dataset.idleLabel = button.textContent;
        button.dataset.loadingLabel = text;
        button.setAttribute('aria-busy', 'true');
        button.textContent = text;
        if (!button.hidden && document.activeElement === document.body && dialog.open) heading.focus();
      }
      if (!busy || button !== resend) updateResend();
    },
    cooldown(until) { resendUntil = until; updateResend(); },
  };
}

export function configureCircleAppearance(sdk) {
  const theme = getComputedStyle(document.documentElement);
  const color = name => theme.getPropertyValue('--' + name).trim();
  const secondary = '#adb8c9';
  sdk.setThemeColor?.({
    bg: color('panel'), backdrop: color('bg'), backdropOpacity: 0.78, divider: '#344154',
    textMain: color('text'), textMain2: color('text'), textAuxiliary: secondary, textAuxiliary2: secondary,
    textSummary: color('text'), textSummaryHighlight: color('cyan'), textDetailToggle: color('cyan'),
    textInteractive: color('cyan'), interactiveBg: color('panel3'), tooltipText: color('text'), tooltipBg: color('panel3'),
    success: color('green'), error: color('red'), textPlaceholder: secondary,
    inputText: color('text'), inputBg: color('bg'), inputBgDisabled: color('panel3'),
    inputBorderFocused: color('cyan'), inputBorderFocusedError: color('red'),
    dropdownBg: color('panel2'), dropdownBorderIsOpen: color('cyan'), dropdownBorderError: color('red'),
    mainBtnText: color('bg'), mainBtnTextOnHover: color('bg'), mainBtnBg: color('cyan'), mainBtnBgOnHover: color('cyan2'),
    mainBtnBgDisabled: color('panel3'), mainBtnTextDisabled: secondary,
    secondBtnText: color('text'), secondBtnTextDisabled: secondary, secondBtnBorder: '#53647e',
    secondBtnTextOnHover: color('cyan'), secondBtnBorderOnHover: color('cyan'), secondBtnBorderDisabled: '#344154',
    secondBtnBgOnHover: color('panel3'), plainBtnText: color('cyan'), plainBtnTextDisabled: secondary,
    plainBtnTextOnHover: color('text'), plainBtnBg: color('panel'), plainBtnBgOnHover: color('panel3'),
    pinDotBase: color('bg'), pinDotBaseBorder: secondary, pinDotActivated: color('cyan'), enteredPinText: color('text'),
    recoverPinHintTitle: color('text'), recoverPinHintTitleBg: color('panel2'), recoverPinHint: secondary,
    titleGradients: [color('text'), color('text')],
  });
  sdk.setLocalizations?.({
    emailOtp: { title: 'Verify your email', resendHint: 'Didn’t get the code?', resend: 'Resend code' },
  });
}

export function otpErrorText(error) {
  const code = Number(error?.code);
  if ([155130, 155131, 155132, 155143, 155144, 155145, 155146].includes(code)) {
    return { expired: true, text: 'This code is no longer valid. Request a new code.' };
  }
  if ([155133, 155134].includes(code)) return { text: 'That code didn’t match. Check your email and try again.' };
  if ([155141, 155142].includes(code)) return { wait: 3_600_000, text: 'Too many attempts. Try again in an hour.' };
  if (code === 155701) return { text: 'Verification canceled. You can try again when you’re ready.' };
  return { text: 'We couldn’t verify your email. Check your connection and try again.' };
}
