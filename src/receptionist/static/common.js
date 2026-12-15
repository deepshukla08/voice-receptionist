// Small helpers shared by the pages.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtClock(s) {
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function theme(btn) {
  if (!btn) return;
  btn.addEventListener('click', () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('vr-theme', root.dataset.theme); } catch (_) { /* private mode */ }
  });
}

// receptionists this browser created (ids are unguessable: whoever has the link can call it)
export function myAgents() {
  try { return JSON.parse(localStorage.getItem('vr-agents') || '[]').filter((a) => a && a.id && a.name); } catch (_) { return []; }
}

export function rememberAgent(a) {
  const list = myAgents().filter((x) => x.id !== a.id);
  list.unshift({ id: a.id, name: a.name, at: Date.now() });
  try { localStorage.setItem('vr-agents', JSON.stringify(list.slice(0, 20))); } catch (_) { /* private mode */ }
}

export function forgetAgent(id) {
  try { localStorage.setItem('vr-agents', JSON.stringify(myAgents().filter((x) => x.id !== id))); } catch (_) { /* private mode */ }
}
