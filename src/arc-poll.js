export function arcPollDelay(attempt, limited = false, base = 6000, max = 60_000) {
  return Math.min(max, Math.max(limited ? 20_000 : base, base * 2 ** Math.min(5, Math.floor(attempt / 3))));
}

// Call update when the view or its pending state changes.
export function createVisiblePoll({ visible, pending, run, base, max, doc = document,
  schedule = setTimeout, cancel = clearTimeout }) {
  let timer;
  let running = false;
  let stopped = false;
  let attempts = 0;
  let limited = false;
  const ready = () => !stopped && !doc.hidden && visible() && pending();
  function update(immediate = false) {
    if (!ready() || immediate) {
      cancel(timer);
      timer = undefined;
    }
    if (!pending()) { attempts = 0; limited = false; }
    if (running || timer !== undefined || !ready()) return;
    timer = schedule(async () => {
      timer = undefined;
      if (!ready()) return;
      running = true;
      try { limited = await run() === false; }
      catch { limited = true; }
      finally {
        running = false;
        attempts++;
        update();
      }
    }, immediate ? 0 : arcPollDelay(attempts, limited, base, max));
  }
  const visibility = () => update(!doc.hidden);
  doc.addEventListener('visibilitychange', visibility);
  return {
    update,
    stop() {
      stopped = true;
      cancel(timer);
      timer = undefined;
      doc.removeEventListener('visibilitychange', visibility);
    },
  };
}
