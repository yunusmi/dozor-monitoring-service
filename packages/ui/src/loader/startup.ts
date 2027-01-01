// Inlined together with the theme bootstrap. No imports or network requests.
export function startLoader(): void {
  const html = document.documentElement;
  const panel = html.hasAttribute('data-panel');
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  let english = html.lang === 'en';
  let show = false;
  try {
    if (panel) english = localStorage.getItem('dozor.locale') === 'en';
    show = !media.matches && !sessionStorage.getItem('dozor.loader');
    if (show) sessionStorage.setItem('dozor.loader', '1');
  } catch {
    show = false;
  }
  if (!show) html.setAttribute('data-no-loader', '');
  if (panel && show) html.setAttribute('data-panel-loader', '');
  const incident = /^\/incidents(?:\/|$)/.test(location.pathname);
  const started = performance.now();
  let ready = !panel;
  let closed = !show;
  let loader: HTMLElement | null = null;
  let status: HTMLElement | null = null;
  let slow: number | undefined;
  let timeout: number | undefined;
  let cleanup: number | undefined;
  const boot = new AbortController();
  const events = new AbortController();
  const options = { signal: events.signal };

  function remove() {
    closed = true;
    clearTimeout(cleanup);
    loader?.remove();
    events.abort();
  }
  function open() {
    if (closed || !loader) return;
    closed = true;
    loader.setAttribute('data-wait', 'off');
    cleanup = window.setTimeout(remove, 900);
  }
  function skip(event: Event) {
    if (closed || !loader || (event.type === 'keydown' && !['Escape', 'Enter'].includes((event as KeyboardEvent).key))) return;
    if (event.type === 'keydown') event.preventDefault();
    open();
  }
  function finish(failed: boolean) {
    observer.disconnect();
    boot.abort();
    clearTimeout(slow);
    clearTimeout(timeout);
    status?.remove();
    ready = true;
    if (failed || incident || !show || media.matches) remove();
    else if (!closed) setTimeout(open, Math.max(0, 2700 - (performance.now() - started)));
  }
  function inspect() {
    if (!loader) {
      loader = document.querySelector('.dzl');
      if (!loader) return;
      if (!show) remove();
      else {
        loader.addEventListener('animationend', (e) => {
          if (e.target === loader && e.animationName === 'dzl-open') remove();
        }, options);
        loader.addEventListener('click', skip, options);
        document.addEventListener('keydown', skip, options);
        media.addEventListener('change', () => { if (media.matches) remove(); }, options);
        if (!panel) cleanup = window.setTimeout(remove, 3700);
      }
    }
    if (!panel) {
      observer.disconnect();
      return;
    }
    status = document.getElementById('dzl-status');
    const note = loader.querySelector<HTMLElement>('.dzl-note');
    if (english && note?.dataset.en) {
      note.textContent = note.dataset.en;
      delete note.dataset.en;
    }
    if (status && !status.textContent) status.textContent = english ? 'Loading' : 'Загрузка';
    if (document.getElementById('root')?.firstElementChild) finish(false);
  }
  const observer = new MutationObserver(inspect);
  observer.observe(html, { childList: true, subtree: true });
  if (panel) {
    slow = window.setTimeout(() => {
      const text = english ? 'Taking longer than usual' : 'Загружаем дольше обычного';
      const note = loader?.querySelector('.dzl-note');
      if (note) note.textContent = text;
      if (status) status.textContent = text;
    }, 8000);
    function fail() {
      if (ready) return;
      // The head script can fail or time out before the body arrives.
      html.setAttribute('data-no-loader', '');
      remove();
      boot.abort();
      clearTimeout(timeout);
      const root = document.getElementById('root');
      if (!root) {
        observer.disconnect();
        const pending = new MutationObserver(() => {
          if (!document.getElementById('root')) return;
          pending.disconnect();
          loader = document.querySelector('.dzl');
          status = document.getElementById('dzl-status');
          fail();
        });
        pending.observe(html, { childList: true, subtree: true });
        return;
      }
      if (!root.firstChild) {
        const error = document.createElement('p');
        error.setAttribute('role', 'alert');
        error.textContent = english ? 'Could not load. Refresh the page' : 'Не получилось загрузить. Обновите страницу';
        root.append(error);
      }
      finish(true);
    }
    window.addEventListener('error', (event: Event) => {
      if (event instanceof ErrorEvent || event.target instanceof HTMLScriptElement) fail();
    }, { capture: true, signal: boot.signal });
    window.addEventListener('unhandledrejection', fail, { signal: boot.signal });
    timeout = window.setTimeout(fail, 15000);
  }
}

// Serialized by the static builds. Keep this function self-contained.
export const openingScript = '(' + startLoader.toString() + ')();';
