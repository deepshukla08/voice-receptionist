import { theme, esc, myAgents, forgetAgent } from '/static/common.js';

theme(document.getElementById('theme'));

function render() {
  const list = myAgents();
  document.getElementById('mine-wrap').hidden = !list.length;
  document.getElementById('mine').innerHTML = list.map((a) => `
    <li><a href="/call?agent=${encodeURIComponent(a.id)}"><b>${esc(a.name)}</b><span>Call</span></a>
      <button class="icon-btn" type="button" data-forget="${esc(a.id)}" aria-label="Remove ${esc(a.name)} from this list"><svg class="i"><use href="#i-x"/></svg></button></li>`).join('');
}

document.getElementById('mine').addEventListener('click', (e) => {
  const b = e.target.closest('[data-forget]');
  if (!b) return;
  forgetAgent(b.dataset.forget);
  render();
});
render();
