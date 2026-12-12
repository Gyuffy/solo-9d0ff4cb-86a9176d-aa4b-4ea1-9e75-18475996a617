/* ========== 校刊花边拼贴协作页 · 前端 ========== */
'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const COLS_FALLBACK = 40;
const ROWS_FALLBACK = 28;
const ESC_KEY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ESC_KEY[ch]);
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function fmtCell(c) {
  if (!c) return '空格（纸底）';
  return `${c.name || c.a} · ${c.c}`;
}

/* ---------------- 全局状态 ---------------- */
let S = null;                 // 服务端权威状态（序列化后）
let CELL = 20;                // 每格像素（自适应）
let tool = 'rect';            // rect | select | inspect
let selectedAuthor = 'a1';
let selectedColor = '#e85d75';
let armedPatchId = null;      // 框选完成后待放置的片段
let selectedCell = null;      // 查看器选中的格子 {x,y}
let focusTrial = null;        // 卡片“定位”高亮的试贴
let confirmWithdraw = null;   // 撤稿二次确认中的署名 id
let resetArmed = false;
let resetTimer = null;
let drag = null;              // 当前指针手势
let localDrag = null;        // 拖动试贴时的本地原点覆盖 {id,x,y}
let inflightConfirm = new Set(); // 同一张试贴同时只允许一个确认请求（只贴一次）
let es = null;
let editorName = localStorage.getItem('collage.editorName') || `编辑${Math.floor(1000 + Math.random() * 9000)}`;

const paper = $('#paper');
const gridCells = $('#gridCells');
const overlay = $('#overlay');
const marqueeEl = $('#marquee');
const hoverEl = $('#hoverCell');
const paperScroll = $('#paperScroll');

/* ---------------- API / SSE ---------------- */
async function fetchState() {
  const r = await fetch('/api/state');
  const data = await r.json();
  return data.state;
}

/* 只接受更新的画布：迟到的回复（更旧的 rev 或已被清空/重载的纪元）不能抹掉刚贴的图案。 */
function applyState(next) {
  if (!next) return false;
  if (S && next.epoch === S.epoch && Number(next.rev) <= Number(S.rev)) return false;
  S = next;
  renderAll();
  return true;
}

async function sendOp(op) {
  const r = await fetch('/api/op', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...op, by: editorName }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) {
    throw Object.assign(new Error(data.error || `操作失败（${r.status}）`), { status: r.status });
  }
  if (data.state) applyState(data.state);
  return data;
}

function connectSSE() {
  if (es) { try { es.close(); } catch { /* noop */ } }
  setConn(true, '连接中…');
  es = new EventSource(`/api/events?name=${encodeURIComponent(editorName)}`);
  es.addEventListener('open', () => setConn(true, '已连接'));
  es.addEventListener('error', () => setConn(false, '重连中…'));
  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'hello') {
      S = msg.state;   // （重）连后的完整同步，直接采用
      renderAll();
    } else if (msg.type === 'state') {
      applyState(msg.state); // 乱序/迟到的广播按 rev 与纪元丢弃
    } else if (msg.type === 'presence') {
      renderPresence(msg.presence);
    }
  };
}

function setConn(online, text) {
  const el = $('#connStatus');
  el.classList.toggle('offline', !online);
  el.querySelector('b').textContent = text;
}

/* ---------------- Toast ---------------- */
function toast(message, kind = 'info') {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'error' : kind === 'success' ? 'success' : ''}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => el.remove(), 3000);
}

/* ---------------- 尺寸自适应 ---------------- */
function computeCell() {
  if (!S) return;
  const pad = 40; // paper-scroll 内边距 18*2 + 余量
  const cw = paperScroll.clientWidth - pad;
  const ch = paperScroll.clientHeight - pad;
  const c = clamp(Math.floor(Math.min(cw / S.cols, ch / S.rows)), 13, 28);
  if (c !== CELL) {
    CELL = c;
    paper.style.setProperty('--cell', `${c}px`);
  }
}

/* ---------------- 状态派生 ---------------- */
function authorById(id) { return (S?.authors || []).find((a) => a.id === id); }
function authorNameOf(id) { return authorById(id)?.name || id; }
function patchById(id) { return S?.patches.find((p) => p.id === id) || null; }
function trialById(id) { return S?.trials.find((t) => t.id === id) || null; }

function visibleGrid() {
  const vis = new Array(S.cols * S.rows).fill(null);
  for (let i = 0; i < S.cells.length; i += 1) {
    const stack = S.cells[i];
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      const e = stack[k];
      if (!S.withdrawn.includes(e.a)) { vis[i] = { a: e.a, c: e.c }; break; }
    }
  }
  return vis;
}

function activeTrials() { return S.trials.filter((t) => t.status === 'active'); }
function awaitingTrials() { return activeTrials().filter((t) => t.awaiting); }

/* ---------------- 渲染：左栏 ---------------- */
function renderAuthorPicker() {
  const box = $('#authorPicker');
  box.innerHTML = S.authors.map((a) => {
    const withdrawn = S.withdrawn.includes(a.id);
    return `
      <button type="button" class="author-chip ${selectedAuthor === a.id ? 'active' : ''} ${withdrawn ? 'withdrawn-chip' : ''}"
              data-author="${esc(a.id)}" role="radio" aria-checked="${selectedAuthor === a.id}">
        <span class="dot" style="background:${esc(a.color)}"></span>
        <span class="nm">${esc(a.name)}</span>
      </button>`;
  }).join('');
}

function renderColorPicker() {
  const box = $('#colorPicker');
  box.innerHTML = S.palette.map((c) => `
    <button type="button" class="swatch ${selectedColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}"
            data-color="${esc(c)}" style="background:${esc(c)}" title="${esc(c)}" aria-label="颜色 ${esc(c)}"></button>
  `).join('');
  $('#colorHex').textContent = selectedColor;
  const native = $('#customColor');
  if (/^#[0-9a-fA-F]{6}$/.test(selectedColor)) native.value = selectedColor;
}

function renderAuthorPanel() {
  const vis = visibleGrid();
  const counts = new Map();
  for (const v of vis) if (v) counts.set(v.a, (counts.get(v.a) || 0) + 1);
  const box = $('#authorPanel');
  box.innerHTML = S.authors.map((a) => {
    const gone = S.withdrawn.includes(a.id);
    const count = counts.get(a.id) || 0;
    if (confirmWithdraw === a.id) {
      return `
        <div class="author-row" data-author-row="${esc(a.id)}">
          <span class="dot" style="background:${esc(a.color)}"></span>
          <span class="a-name">${esc(a.name)}</span>
          <span class="spacer"></span>
          <span class="confirm-inline">
            <span class="q">撤掉其全部笔迹？</span>
            <button class="btn btn-mini btn-danger" data-act="confirm-withdraw" data-author="${esc(a.id)}" type="button">确认撤稿</button>
            <button class="btn btn-mini btn-ghost" data-act="cancel-withdraw" type="button">取消</button>
          </span>
        </div>`;
    }
    return `
      <div class="author-row ${gone ? 'withdrawn-row' : ''}">
        <span class="dot" style="background:${esc(a.color)}"></span>
        <span class="a-name">${esc(a.name)}</span>
        <span class="a-count">${gone ? '已撤稿' : `可见 ${count} 格`}</span>
        <span class="spacer"></span>
        ${gone
          ? `<span class="tag-out">已透明</span><button class="btn btn-mini btn-ghost" data-act="restore" data-author="${esc(a.id)}" type="button">恢复</button>`
          : `<button class="btn btn-mini btn-danger" data-act="withdraw" data-author="${esc(a.id)}" type="button">撤稿</button>`}
      </div>`;
  }).join('');
}

/* ---------------- 渲染：方格层 ---------------- */
function renderGrid() {
  const vis = visibleGrid();
  const parts = [];
  for (let y = 0; y < S.rows; y += 1) {
    for (let x = 0; x < S.cols; x += 1) {
      const i = y * S.cols + x;
      const v = vis[i];
      const title = v ? `(${x},${y}) ${authorNameOf(v.a)} · ${v.c}` : `(${x},${y}) 空格 · 纸底`;
      parts.push(
        `<div class="cell ${v ? 'occupied' : ''}" data-x="${x}" data-y="${y}" title="${esc(title)}"${
          v ? ` style="background:${esc(v.c)}"` : ''
        }></div>`,
      );
    }
  }
  gridCells.innerHTML = parts.join('');
}

/* ---------------- 渲染：试贴覆盖层与变化标记 ---------------- */
function renderOverlay() {
  if (!S) return;
  const ghosts = [];
  const marks = [];
  const badges = [];

  for (const t of activeTrials()) {
    const p = patchById(t.patchId);
    if (!p) continue;
    const dragHere = localDrag && localDrag.id === t.id;
    const ox = dragHere ? localDrag.x : t.x;
    const oy = dragHere ? localDrag.y : t.y;
    const focused = focusTrial === t.id || dragHere;

    for (const [key, cell] of Object.entries(p.cells)) {
      const [lx, ly] = key.split(',').map(Number);
      const wx = ox + lx;
      const wy = oy + ly;
      if (S.withdrawn.includes(cell.a)) continue; // 撤稿格在贴片里也透明
      ghosts.push(
        `<div class="ghost ${focused ? 'focused' : ''} ${dragHere ? 'drag-local' : ''}" data-trial="${esc(t.id)}"
           style="left:${wx * CELL}px;top:${wy * CELL}px;background:${esc(cell.c)};--accent:${esc(t.accent)}"
           title="试贴 #${t.num} · ${esc(authorNameOf(cell.a))} · ${esc(cell.c)} · 目标(${wx},${wy})"></div>`,
      );
    }

    for (const ch of t.patchChanges || []) {
      if (ch.reason === 'restored') {
        marks.push(
          `<div class="mark-patch restored" style="left:${ch.x * CELL}px;top:${ch.y * CELL}px"
             title="贴片变化：${esc(ch.name)} 的撤稿已恢复，该格笔迹重新出现（颜色 ${esc(ch.c)}），与点击确认时看到的画面不同">↺</div>`,
        );
      } else {
        marks.push(
          `<div class="mark-patch" style="left:${ch.x * CELL}px;top:${ch.y * CELL}px"
             title="贴片变化：${esc(ch.name)} 的该格已按署名撤稿，此处变透明（原颜色 ${esc(ch.c)}）">✕</div>`,
        );
      }
    }
    if (!dragHere) {
      for (const ch of t.targetChanges || []) {
        marks.push(
          `<div class="mark-target ${t.awaiting ? 'strong' : ''}" style="left:${ch.x * CELL}px;top:${ch.y * CELL}px"
             title="目标格 (${ch.x},${ch.y}) 已换颜色或署名：${esc(fmtCell(ch.from))} → ${esc(fmtCell(ch.to))}"></div>`,
        );
      }
    }

    const movedHere = !dragHere && t.awaiting && t.moved;
    badges.push(
      `<div class="trial-badge ${t.awaiting ? 'needs' : ''}"
         style="left:${ox * CELL + 2}px;top:${oy * CELL + 2}px;background:${t.awaiting ? '#dc2626' : t.accent}">
         试贴#${t.num}${movedHere ? ' · 已移位' : t.awaiting ? ' · 待重新确认' : ''}</div>`,
    );
    if (movedHere) {
      marks.push(
        `<div class="mark-moved" style="left:${ox * CELL}px;top:${oy * CELL}px;width:${p.w * CELL}px;height:${p.h * CELL}px"
           title="试贴 #${t.num} 在确认后被移到了新位置，点击时看到的画面已失效，整片不贴，等重新确认"></div>`,
      );
    }
  }
  overlay.innerHTML = ghosts.join('') + marks.join('') + badges.join('');
}

function renderMarquee() {
  if (!drag || (drag.kind !== 'rect' && drag.kind !== 'select')) {
    marqueeEl.hidden = true;
    return;
  }
  const x0 = Math.min(drag.x0, drag.x1);
  const y0 = Math.min(drag.y0, drag.y1);
  const x1 = Math.max(drag.x0, drag.x1);
  const y1 = Math.max(drag.y0, drag.y1);
  marqueeEl.hidden = false;
  marqueeEl.className = `marquee ${drag.kind === 'rect' ? 'rect' : 'select'}`;
  marqueeEl.style.left = `${x0 * CELL}px`;
  marqueeEl.style.top = `${y0 * CELL}px`;
  marqueeEl.style.width = `${(x1 - x0 + 1) * CELL}px`;
  marqueeEl.style.height = `${(y1 - y0 + 1) * CELL}px`;
  $('#coordReadout').textContent = `选区 (${x0},${y0})–(${x1},${y1}) · ${x1 - x0 + 1}×${y1 - y0 + 1}`;
}

function updateHover(cell) {
  if (!cell) { hoverEl.hidden = true; return; }
  hoverEl.hidden = false;
  hoverEl.style.left = `${cell.x * CELL}px`;
  hoverEl.style.top = `${cell.y * CELL}px`;
  if (!drag) $('#coordReadout').textContent = `格子 (${cell.x},${cell.y})`;
}

/* ---------------- 渲染：待贴队列 ---------------- */
function diffDetails(changes, kind) {
  if (!changes || !changes.length) return '';
  const rows = changes.slice(0, 40).map((ch) => {
    if (kind === 'patch') {
      if (ch.reason === 'restored') {
        return `<div class="dc">(#${ch.x},${ch.y})</div><div>${esc(ch.name)} 的撤稿已恢复，贴片此格笔迹重现（<span class="mini-swatch" style="background:${esc(ch.c)}"></span>${esc(ch.c)}），点击确认时它还是透明的</div>`;
      }
      return `<div class="dc">(#${ch.x},${ch.y})</div><div>${esc(ch.name)} 的笔迹已撤稿，贴片此格透明（原色 <span class="mini-swatch" style="background:${esc(ch.c)}"></span>${esc(ch.c)}）</div>`;
    }
    return `<div class="dc">(${ch.x},${ch.y})</div><div>${esc(fmtCell(ch.from))} → <b>${esc(fmtCell(ch.to))}</b></div>`;
  }).join('');
  const more = changes.length > 40 ? `<div class="dc"></div><div>…另有 ${changes.length - 40} 处</div>` : '';
  return `<details><summary>查看 ${changes.length} 处变化明细</summary><div class="diff-grid">${rows}${more}</div></details>`;
}

function renderTrialPanel() {
  const box = $('#trialPanel');
  const actives = activeTrials().slice().sort((a, b) => a.num - b.num);
  const finished = S.trials.filter((t) => t.status !== 'active').slice().reverse();
  $('#queueCount').textContent = actives.length ? `（${actives.length} 个预览中）` : '';

  let html = '';
  if (!actives.length && !S.patches.length) {
    html = `<div class="empty-queue">还没有试贴。<br/>先在左侧选择「框选试贴」，<br/>在方格纸上拖框一段花边即可生成预览。</div>`;
  }

  for (const t of actives) {
    const p = patchById(t.patchId);
    const cls = t.awaiting ? 'needs-reconfirm' : '';
    const status = t.awaiting
      ? `<span class="trial-status st-await">变化待重新确认</span>`
      : `<span class="trial-status st-active">预览中 · 排队 #${t.num}</span>`;
    const movedBox = t.awaiting && t.moved
      ? `<div class="diff-box moved-diff"><b>试贴已移位</b>：确认之后这张试贴被拖到了别处，点击时看到的位置已失效，整片不贴，请按当前位置重新确认。</div>`
      : '';
    const restoredCount = (t.patchChanges || []).filter((c) => c.reason === 'restored').length;
    const withdrawnCount = (t.patchChanges || []).length - restoredCount;
    const patchText = restoredCount
      ? `贴片可见图案变化 ${t.patchChanges.length} 格${withdrawnCount ? `（撤稿透明 ${withdrawnCount} 格、恢复重现 ${restoredCount} 格）` : '（撤稿恢复后笔迹重现）'}。`
      : `撤稿使该生在片段中的笔迹变透明（${t.patchChanges.length} 格）。`;
    const patchDiff = t.patchChanges.length
      ? `<div class="diff-box patch-diff"><b>贴片变化 ${t.patchChanges.length} 格</b>：${patchText}${diffDetails(t.patchChanges, 'patch')}</div>`
      : '';
    const targetDiff = t.targetChanges.length
      ? `<div class="diff-box target-diff"><b>目标变化 ${t.targetChanges.length} 格</b>：要盖住的格子换了颜色或署名。${diffDetails(t.targetChanges, 'target')}</div>`
      : '';

    html += `
      <div class="trial-card ${cls}" id="trial-card-${esc(t.id)}" style="--accent:${esc(t.accent)}" data-trial-card="${esc(t.id)}">
        <div class="trial-head">
          <span class="trial-title">试贴 #${t.num}</span>
          ${status}
        </div>
        <div class="trial-meta">
          片段 #${p ? p.num : '?'}：框选 (${p ? p.x0 : '?'},${p ? p.y0 : '?'})–(${p ? p.x1 : '?'},${p ? p.y1 : '?'})，保留 ${p ? p.count : 0} 个有色格<br/>
          目标左上角 <code>(${t.x},${t.y})</code> · ${t.by ? `放置人：${esc(t.by)}` : ''}
        </div>
        ${movedBox}
        ${patchDiff}
        ${targetDiff}
        <div class="trial-actions">
          ${t.awaiting
            ? `<button class="btn btn-sm btn-warn" data-act="confirm-trial" data-reconfirm="1" data-id="${esc(t.id)}" type="button">重新确认并粘贴</button>`
            : `<button class="btn btn-sm btn-green" data-act="confirm-trial" data-reconfirm="0" data-id="${esc(t.id)}" type="button">确认粘贴</button>`}
          <button class="btn btn-sm btn-ghost" data-act="locate-trial" data-id="${esc(t.id)}" type="button">定位预览</button>
          <button class="btn btn-sm btn-ghost" data-act="queue-same" data-id="${esc(t.id)}" type="button">同位置再排队</button>
          <button class="btn btn-sm btn-ghost" data-act="cancel-trial" data-id="${esc(t.id)}" type="button">取消</button>
        </div>
      </div>`;
  }

  if (S.patches.length) {
    html += `<div class="patch-sub">
      <div class="patch-sub-title">框选片段（快照，可反复试贴）</div>`;
    for (const p of S.patches.slice().reverse()) {
      const armed = armedPatchId === p.id;
      html += `
        <div class="patch-item">
          <span>片段 #${p.num} · (${p.x0},${p.y0})–(${p.x1},${p.y1}) · ${p.count} 格</span>
          <span class="spacer"></span>
          <button class="btn btn-mini ${armed ? 'btn-primary' : 'btn-ghost'}" data-act="arm-patch" data-id="${esc(p.id)}" type="button">${armed ? '放置中…' : '放置试贴'}</button>
        </div>`;
    }
    html += `</div>`;
  }

  if (finished.length) {
    html += `<div class="patch-sub"><div class="patch-sub-title">已结束的试贴</div>`;
    for (const t of finished.slice(0, 12)) {
      const paste = S.pastes.find((ps) => ps.id === t.pasteId);
      const tag = t.status === 'confirmed'
        ? `<span class="trial-status st-done">已粘贴${paste ? ` → 转贴 #${paste.num}` : ''}</span>`
        : `<span class="trial-status st-cancel">已取消</span>`;
      html += `<div class="patch-item"><span>试贴 #${t.num} @ (${t.x},${t.y})</span><span class="spacer"></span>${tag}</div>`;
    }
    html += `</div>`;
  }

  box.innerHTML = html;
}

/* ---------------- 渲染：格子信息 ---------------- */
function inspectCell(x, y) {
  selectedCell = { x, y };
  renderInspector();
}

function renderInspector() {
  const box = $('#inspector');
  if (!selectedCell) {
    box.innerHTML = `<p class="muted">切到「点格查署名」后点击任意方格，可查看该格当前署名、颜色以及被覆盖的叠层。</p>`;
    return;
  }
  const { x, y } = selectedCell;
  const stack = S.cells[y * S.cols + x] || [];
  const current = visibleAtClient(x, y);

  let head = `
    <div class="insp-head">
      <span class="insp-coord">格子 (${x}, ${y})</span>
    </div>`;
  let currentHtml;
  if (current) {
    currentHtml = `
      <div class="insp-current">
        <span class="insp-swatch" style="background:${esc(current.c)}"></span>
        <div>
          <div><b>${esc(authorNameOf(current.a))}</b> <span class="muted">当前可见署名</span></div>
          <code>${esc(current.c)}</code>
        </div>
      </div>`;
  } else {
    currentHtml = `<div class="insp-current"><span class="insp-swatch" style="background:repeating-linear-gradient(45deg,#f3ead6 0 4px,#fff 4px 8px)"></span><div><b>空格</b> <span class="muted">· 只有方格纸底，任何贴片空格都不遮底</span></div></div>`;
  }

  let stackHtml = '';
  if (stack.length) {
    const items = stack.slice().reverse().map((e, i) => {
      const gone = S.withdrawn.includes(e.a);
      const isTopAlive = i === 0 && !gone;
      let source = '原画矩形';
      if (e.k === 'r') {
        const r = S.rects.find((rr) => rr.id === e.r);
        source = `原画矩形 #${r ? r.num : e.r}`;
      } else {
        const ps = S.pastes.find((pp) => pp.id === e.r);
        source = `历次转贴 #${ps ? ps.num : e.r}`;
      }
      const badge = gone
        ? `<span class="insp-badge gone">已撤稿·透明</span>`
        : isTopAlive ? `<span class="insp-badge top">当前可见</span>` : '';
      return `
        <li class="${gone ? 'removed' : ''}">
          <span class="insp-swatch" style="width:16px;height:16px;border-radius:4px;background:${esc(e.c)}"></span>
          <span><b>${esc(authorNameOf(e.a))}</b> · <code>${esc(e.c)}</code></span>
          ${badge}
          <span class="layer-tag">${esc(source)}</span>
        </li>`;
    }).join('');
    stackHtml = `<ul class="insp-stack">${items}</ul>`;
  } else {
    stackHtml = `<p class="muted">这一格还没有任何笔迹叠层。</p>`;
  }
  box.innerHTML = head + currentHtml + stackHtml;
}

function visibleAtClient(x, y) {
  const stack = S.cells[y * S.cols + x] || [];
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    const e = stack[k];
    if (!S.withdrawn.includes(e.a)) return { a: e.a, c: e.c };
  }
  return null;
}

/* ---------------- 渲染：记录 / 在线 / 横幅 / 放置条 ---------------- */
function renderLog() {
  const box = $('#logPanel');
  box.innerHTML = S.log.slice(0, 60).map((l) =>
    `<li class="kind-${esc(l.kind || 'info')}"><span class="log-time">${esc(l.time)}</span>${esc(l.text)}</li>`,
  ).join('') || '<li class="muted">暂无记录</li>';
}

function renderPresence(list) {
  const box = $('#presence');
  box.innerHTML = (list || []).map((p) =>
    `<span class="presence-chip" title="在线 ${p.count} 个连接">${esc(p.name)}${p.count > 1 ? ` ×${p.count}` : ''}</span>`,
  ).join('');
}

function renderPlaceBar() {
  const bar = $('#placeBar');
  if (armedPatchId && patchById(armedPatchId)) {
    const p = patchById(armedPatchId);
    bar.hidden = false;
    $('#placePatchId').textContent = `#${p.num}`;
  } else {
    bar.hidden = true;
    if (armedPatchId) armedPatchId = null;
  }
}

function renderConflictBanner() {
  const banner = $('#conflictBanner');
  const awaiting = awaitingTrials();
  if (!awaiting.length) { banner.hidden = true; return; }
  const t = awaiting[0];
  const parts = [];
  if (t.moved) parts.push('试贴已移了位');
  if (t.patchChanges.length) {
    const restored = t.patchChanges.filter((c) => c.reason === 'restored').length;
    parts.push(`贴片内 ${t.patchChanges.length} 格可见图案变了${restored ? `（含 ${restored} 格恢复重现）` : '（撤稿变透明）'}`);
  }
  if (t.targetChanges.length) parts.push(`目标区 ${t.targetChanges.length} 格换了颜色或署名`);
  const more = awaiting.length > 1 ? `（另有 ${awaiting.length - 1} 个试贴待重新确认）` : '';
  $('#conflictBannerText').innerHTML =
    `试贴 <b>#${t.num}</b> 确认时发现变化：${esc(parts.join('；'))}。变化已用红/黄标记在方格纸上标出，<b>整片等重新确认</b>。${esc(more)}`;
  banner.hidden = false;
}

function updateToolHint() {
  const hints = {
    rect: '在方格纸上按住拖动，画出以当前署名和颜色填充的实心矩形；单击可画 1 格。',
    select: armedPatchId
      ? '片段已框选：点击目标格放置试贴（可连续放多个到同位置排队）；在纸上拖出新区域可重新框选；拖动已有预览可移位。'
      : '按住拖动框选一段花边，松开即生成片段快照（保留当时各格可见颜色与署名，空格透明不遮底），随后点击别处试贴。',
    inspect: '点击任意方格，查看该格当前署名、颜色，以及被后续矩形或转贴遮住的每一层笔迹。',
  };
  $('#toolHint').textContent = hints[tool];
  paper.className = `paper tool-${tool}`;
  for (const b of $$('.tool-btn')) {
    const on = b.dataset.tool === tool;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}

function renderAll() {
  if (!S) return;
  $('#paperMeta').textContent = `方格纸 ${S.cols} × ${S.rows} · 修订 #${S.rev}`;
  renderAuthorPicker();
  renderColorPicker();
  renderAuthorPanel();
  renderGrid();
  renderOverlay();
  renderTrialPanel();
  renderInspector();
  renderLog();
  renderPlaceBar();
  renderConflictBanner();
  updateToolHint();
  computeCell();
}

/* ---------------- 工具切换 ---------------- */
function setTool(next) {
  tool = next;
  if (next !== 'select') armedPatchId = null;
  renderPlaceBar();
  updateToolHint();
}

/* ---------------- 指针交互 ---------------- */
function eventCell(e) {
  const r = gridCells.getBoundingClientRect();
  const x = Math.floor((e.clientX - r.left) / CELL);
  const y = Math.floor((e.clientY - r.top) / CELL);
  if (x < 0 || y < 0 || x >= S.cols || y >= S.rows) return null;
  return { x, y };
}

paper.addEventListener('pointerdown', (e) => {
  if (!S) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const cell = eventCell(e);
  if (!cell) return;
  try { paper.setPointerCapture(e.pointerId); } catch { /* noop */ }

  if (tool === 'rect') {
    drag = { kind: 'rect', pid: e.pointerId, x0: cell.x, y0: cell.y, x1: cell.x, y1: cell.y };
    renderMarquee();
  } else if (tool === 'select') {
    const ghostEl = e.target.closest ? e.target.closest('.ghost') : null;
    if (ghostEl && ghostEl.dataset.trial) {
      const t = trialById(ghostEl.dataset.trial);
      if (t && t.status === 'active') {
        drag = {
          kind: 'trial-press', pid: e.pointerId, id: t.id,
          origX: t.x, origY: t.y, x: t.x, y: t.y,
          startClientX: e.clientX, startClientY: e.clientY, moved: false,
        };
        return;
      }
    }
    drag = { kind: 'select', pid: e.pointerId, x0: cell.x, y0: cell.y, x1: cell.x, y1: cell.y };
    renderMarquee();
  } else if (tool === 'inspect') {
    drag = { kind: 'inspect', pid: e.pointerId, x: cell.x, y: cell.y, startClientX: e.clientX, startClientY: e.clientY, moved: false };
  }
});

paper.addEventListener('pointermove', (e) => {
  const cell = eventCell(e);
  updateHover(cell);
  if (!drag || drag.pid !== e.pointerId) return;

  if (drag.kind === 'rect' || drag.kind === 'select') {
    if (cell) {
      drag.x1 = cell.x; drag.y1 = cell.y;
      renderMarquee();
    }
  } else if (drag.kind === 'trial-press') {
    const dx = Math.round((e.clientX - drag.startClientX) / CELL);
    const dy = Math.round((e.clientY - drag.startClientY) / CELL);
    const t = trialById(drag.id);
    const p = t ? patchById(t.patchId) : null;
    if (t && p) {
      drag.x = clamp(drag.origX + dx, 0, S.cols - p.w);
      drag.y = clamp(drag.origY + dy, 0, S.rows - p.h);
      drag.moved = drag.x !== drag.origX || drag.y !== drag.origY;
      if (drag.moved) { localDrag = { id: drag.id, x: drag.x, y: drag.y }; renderOverlay(); }
    }
  } else if (drag.kind === 'inspect') {
    if (Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 6) drag.moved = true;
    if (cell) { drag.x = cell.x; drag.y = cell.y; }
  }
});

async function endPointer(e) {
  if (!drag || drag.pid !== e.pointerId) return;
  const d = drag;
  drag = null;
  marqueeEl.hidden = true;
  try {
    if (d.kind === 'rect') {
      const x0 = Math.min(d.x0, d.x1);
      const y0 = Math.min(d.y0, d.y1);
      const x1 = Math.max(d.x0, d.x1);
      const y1 = Math.max(d.y0, d.y1);
      await sendOp({
        type: 'rect', authorId: selectedAuthor, color: selectedColor,
        x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1,
      });
      $('#coordReadout').textContent = `已画矩形 (${x0},${y0}) ${x1 - x0 + 1}×${y1 - y0 + 1}`;
    } else if (d.kind === 'select') {
      const spanX = Math.abs(d.x1 - d.x0);
      const spanY = Math.abs(d.y1 - d.y0);
      if (spanX === 0 && spanY === 0) {
        // 单击：有待放置片段时在该格放置；否则提示框选
        if (armedPatchId && patchById(armedPatchId)) {
          await placeTrialAt(d.x0, d.y0);
        } else {
          toast('按住鼠标拖出一个框，框住一段花边');
        }
      } else {
        const x0 = Math.min(d.x0, d.x1);
        const y0 = Math.min(d.y0, d.y1);
        const x1 = Math.max(d.x0, d.x1);
        const y1 = Math.max(d.y0, d.y1);
        const data = await sendOp({ type: 'patch', x0, y0, x1, y1 });
        if (data?.patch) {
          armedPatchId = data.patch.id;
          renderPlaceBar();
          updateToolHint();
          toast(`片段 #${data.patch.num} 已保留（${data.patch.count} 个有色格），点击目标格试贴`, 'success');
        }
      }
    } else if (d.kind === 'trial-press') {
      localDrag = null;
      if (d.moved) {
        await sendOp({ type: 'move-trial', id: d.id, x: d.x, y: d.y });
      } else if (armedPatchId && patchById(armedPatchId)) {
        // 在已有预览上单击 = 用当前武装片段在同一位置排队再贴一个
        const t = trialById(d.id);
        if (t) await createTrial(armedPatchId, t.x, t.y);
      } else {
        focusTrial = d.id;
        renderOverlay();
      }
    } else if (d.kind === 'inspect') {
      inspectCell(d.x, d.y);
    }
  } catch (err) {
    localDrag = null;
    renderAll();
    toast(err.message, 'error');
  }
}
paper.addEventListener('pointerup', endPointer);
paper.addEventListener('pointercancel', () => {
  drag = null; localDrag = null; marqueeEl.hidden = true; renderOverlay();
});
paper.addEventListener('pointerleave', () => { hoverEl.hidden = true; });

/* ---------------- 试贴动作 ---------------- */
async function placeTrialAt(cx, cy) {
  const p = patchById(armedPatchId);
  if (!p) { armedPatchId = null; renderPlaceBar(); return; }
  const x = clamp(cx, 0, S.cols - p.w);
  const y = clamp(cy, 0, S.rows - p.h);
  await createTrial(p.id, x, y);
}

async function createTrial(patchId, x, y) {
  const data = await sendOp({ type: 'trial', patchId, x, y });
  if (data?.trial) {
    focusTrial = data.trial.id;
    toast(`试贴 #${data.trial.num} 预览已放到 (${x},${y})，可继续排队`, 'success');
  }
  return data;
}

function locateTrial(id) {
  const t = trialById(id);
  if (!t) return;
  focusTrial = id;
  renderOverlay();
  const pr = paper.getBoundingClientRect();
  const sr = paperScroll.getBoundingClientRect();
  paperScroll.scrollBy({
    left: paperScroll.scrollLeft + (pr.left + t.x * CELL - sr.left) - 70,
    top: paperScroll.scrollTop + (pr.top + t.y * CELL - sr.top) - 70,
    behavior: 'smooth',
  });
  const card = $(`#trial-card-${id}`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  }
}

async function confirmTrial(id, reconfirm) {
  if (inflightConfirm.has(id)) return; // 重复点击/双端同时点：同一张试贴只发一次
  const t = trialById(id);
  if (!t) return;
  inflightConfirm.add(id);
  let data;
  try {
    data = await sendOp({
      type: 'confirm-trial',
      id,
      reconfirm: !!reconfirm,
      view: buildTrialView(t), // 每次确认都以点击时看到的画面为准
    });
  } catch (err) {
    // 409：旧纪元确认 / 试贴已被处理；服务端权威状态会经 SSE 刷新本页
    toast(err.message, 'error');
    inflightConfirm.delete(id);
    return;
  }
  inflightConfirm.delete(id);
  if (data?.applied) {
    focusTrial = null;
    const num = trialById(id)?.num || t.num;
    toast(`试贴 #${num} 已确认粘贴到方格纸`, 'success');
  } else if (data?.awaiting) {
    toast('检测到变化，已在纸上标出；整片需重新确认', 'error');
    const card = $(`#trial-card-${id}`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

/* 构造点击瞬间的画面指纹：试贴位置、贴片各格可见图案、要盖住的底格现状，
   以及对应的格版本/署名版本（服务端权威，原样回传）。
   贴片透明洞与框外格子不进指纹——那里的变化不拦截。 */
function buildTrialView(t) {
  const p = patchById(t.patchId);
  const patch = {};
  const targets = {};
  const cellV = {};
  const authorV = {};
  if (p) {
    for (const [key, cell] of Object.entries(p.cells)) {
      const [lx, ly] = key.split(',').map(Number);
      const tx = t.x + lx;
      const ty = t.y + ly;
      patch[key] = S.withdrawn.includes(cell.a) ? null : { a: cell.a, c: cell.c };
      targets[key] = visibleAtClient(tx, ty);
      cellV[key] = S.cellVer[ty * S.cols + tx] || 0;
      authorV[cell.a] = S.authorVer?.[cell.a] || 0;
    }
  }
  return { epoch: S.epoch, x: t.x, y: t.y, patch, targets, cellV, authorV };
}

/* ---------------- 事件委托 ---------------- */
$('#toolRect').addEventListener('click', () => setTool('rect'));
$('#toolSelect').addEventListener('click', () => setTool('select'));
$('#toolInspect').addEventListener('click', () => setTool('inspect'));

$('#authorPicker').addEventListener('click', (e) => {
  const btn = e.target.closest('.author-chip');
  if (!btn) return;
  selectedAuthor = btn.dataset.author;
  const a = authorById(selectedAuthor);
  if (a) {
    selectedColor = a.color;
    $('#customColor').value = a.color;
  }
  renderAuthorPicker();
  renderColorPicker();
});

$('#colorPicker').addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch');
  if (!sw) return;
  selectedColor = sw.dataset.color;
  $('#customColor').value = selectedColor;
  renderColorPicker();
});

$('#customColor').addEventListener('input', (e) => {
  selectedColor = e.target.value;
  $('#colorHex').textContent = selectedColor;
  $$('.swatch').forEach((s) => s.classList.toggle('active', s.dataset.color.toLowerCase() === selectedColor.toLowerCase()));
});

$('#authorPanel').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const aid = btn.dataset.author;
  try {
    if (act === 'withdraw') { confirmWithdraw = aid; renderAuthorPanel(); }
    else if (act === 'cancel-withdraw') { confirmWithdraw = null; renderAuthorPanel(); }
    else if (act === 'confirm-withdraw') {
      confirmWithdraw = null;
      const a = authorById(aid);
      await sendOp({ type: 'withdraw', authorId: aid });
      toast(`已按署名撤回「${a?.name || aid}」的全部笔迹，原画/转贴/待贴均已透明`, 'success');
    } else if (act === 'restore') {
      await sendOp({ type: 'restore', authorId: aid });
      toast(`已恢复「${authorNameOf(aid)}」的笔迹显示`, 'success');
    }
  } catch (err) { toast(err.message, 'error'); }
});

$('#trialPanel').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;
  try {
    if (act === 'confirm-trial') await confirmTrial(id, btn.dataset.reconfirm === '1');
    else if (act === 'cancel-trial') {
      await sendOp({ type: 'cancel-trial', id });
      if (focusTrial === id) focusTrial = null;
      toast('试贴已取消');
    } else if (act === 'locate-trial') locateTrial(id);
    else if (act === 'queue-same') {
      const t = trialById(id);
      if (t) await createTrial(t.patchId, t.x, t.y);
    } else if (act === 'arm-patch') {
      armedPatchId = id;
      setTool('select');
      renderPlaceBar();
      toast('片段已就绪：点击方格设定试贴位置');
    }
  } catch (err) { toast(err.message, 'error'); }
});

$('#cancelPlaceBtn').addEventListener('click', () => {
  armedPatchId = null;
  renderPlaceBar();
  updateToolHint();
});

$('#gotoReconfirmBtn').addEventListener('click', () => {
  const t = awaitingTrials()[0];
  if (t) {
    focusTrial = t.id;
    renderOverlay();
    $(`#trial-card-${t.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
});

$('#seedBtn').addEventListener('click', async () => {
  try {
    await sendOp({ type: 'seed' });
    armedPatchId = null; selectedCell = null; focusTrial = null;
    renderPlaceBar(); renderInspector();
    toast('已载入示例花边与两个同位置试贴，可试撤稿', 'success');
  } catch (err) { toast(err.message, 'error'); }
});

$('#resetBtn').addEventListener('click', () => {
  const btn = $('#resetBtn');
  if (!resetArmed) {
    resetArmed = true;
    btn.textContent = '确认清空？再点一次';
    btn.classList.add('btn-danger');
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetArmed = false;
      btn.textContent = '清空画布';
      btn.classList.remove('btn-danger');
    }, 4000);
    return;
  }
  clearTimeout(resetTimer);
  resetArmed = false;
  btn.textContent = '清空画布';
  btn.classList.remove('btn-danger');
  armedPatchId = null; selectedCell = null; focusTrial = null; confirmWithdraw = null;
  sendOp({ type: 'reset' }).then(() => {
    renderPlaceBar(); renderInspector();
    toast('画布已清空', 'success');
  }).catch((err) => toast(err.message, 'error'));
});

$('#editorName').value = editorName;
$('#editorName').addEventListener('change', (e) => {
  const v = e.target.value.trim().slice(0, 24);
  if (!v) { e.target.value = editorName; return; }
  editorName = v;
  localStorage.setItem('collage.editorName', v);
  connectSSE();
  toast(`当前编辑署名：${v}`);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (armedPatchId) { armedPatchId = null; renderPlaceBar(); updateToolHint(); }
    drag = null; localDrag = null; marqueeEl.hidden = true; renderOverlay();
  }
});

/* 卡片闪烁动画（定位时） */
const styleExtra = document.createElement('style');
styleExtra.textContent = `.trial-card.flash { animation: cardFlash 1.1s ease; }
@keyframes cardFlash { 0%,100% { box-shadow: var(--shadow); } 30% { box-shadow: 0 0 0 3px rgba(37,99,235,.55); } }`;
document.head.appendChild(styleExtra);

/* ---------------- 启动 ---------------- */
async function init() {
  try {
    S = await fetchState();
  } catch (err) {
    toast('无法连接协作服务器，请确认服务已启动', 'error');
    setConn(false, '连接失败');
  }
  if (S) {
    selectedAuthor = S.authors[0].id;
    selectedColor = S.authors[0].color;
    $('#customColor').value = selectedColor;
    $('#colorHex').textContent = selectedColor;
    renderAll();
    computeCell();
  }
  connectSSE();
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => { computeCell(); renderOverlay(); }).observe(paperScroll);
  }
  window.addEventListener('resize', computeCell);
}

init();
