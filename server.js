/**
 * 校刊花边 · 双人方格拼贴协作页
 * 零依赖 Node.js 服务：静态页面 + JSON API + SSE 实时同步。
 *
 * 数据模型要点（对应需求）：
 *  - 每一格维护一条“笔迹叠栈”（底 -> 顶），每条记录属于某个署名(author)。
 *  - 画实心矩形 = 向矩形覆盖的每格压入一条记录；后来的矩形覆盖但不删除旧记录，
 *    因此按署名撤稿时只需过滤该署名的记录，每处自然露出“各自的底画”，包括被遮住的部分。
 *  - 框选片段(patch) 保存框选瞬间各格“可见”的 {署名, 颜色}，空格不入表（不遮底）。
 *  - 试贴(trial) 记录目标原点与放置时目标格的基线 {署名,颜色}；
 *    确认时比对：贴片是否因撤稿改变 / 目标格是否换了颜色或署名。
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const COLS = 40;
const ROWS = 28;
const MAX_BODY = 2 * 1024 * 1024;

const AUTHORS = [
  { id: 'a1', name: '林小满', color: '#e85d75' },
  { id: 'a2', name: '陈墨',   color: '#2f6fed' },
  { id: 'a3', name: '苏晓',   color: '#2fa866' },
  { id: 'a4', name: '周野',   color: '#f0a020' },
  { id: 'a5', name: '何田',   color: '#8b5cf6' },
  { id: 'a6', name: '江莱',   color: '#0ea5b7' },
  { id: 'a7', name: '沈星',   color: '#e056a0' },
  { id: 'a8', name: '赵一',   color: '#64748b' },
];

const PALETTE = [
  '#e85d75', '#ef4444', '#f97316', '#f59e0b',
  '#84cc16', '#22c55e', '#10b981', '#06b6d4',
  '#3b82f6', '#6366f1', '#8b5cf6', '#ec4899',
  '#7c2d12', '#1f2937',
];

const TRIAL_ACCENTS = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626', '#0891b2', '#db2777', '#65a30d'];

function freshState() {
  return {
    app: 'school-magazine-collage',
    epoch: crypto.randomUUID(), // 每次清空/载入示例都换新：旧画面对同号新试贴一律失效
    cols: COLS,
    rows: ROWS,
    authors: AUTHORS,
    palette: PALETTE,
    trialAccents: TRIAL_ACCENTS,
    withdrawn: [],          // 已撤稿的署名 id（永久生效，可恢复）
    authorVer: {},          // 每个署名的“撤稿/恢复版本号”，恢复后也会 +1
    withdrawals: [],        // {authorId, name, by, at}
    cells: Array.from({ length: COLS * ROWS }, () => []), // 每格笔迹叠栈
    cellVer: new Array(COLS * ROWS).fill(0), // 每格内容版本号，任何落格/转贴都 +1
    rects: [],              // 原画矩形操作记录
    patches: [],            // 框选片段（快照）
    trials: [],             // 试贴（待贴 / 已确认 / 已取消）
    pastes: [],             // 历次确认转贴
    log: [],                // 协作动态
    rev: 0,
    seq: { rect: 0, patch: 0, trial: 0, paste: 0, log: 0 },
    createdAt: Date.now(),
  };
}

let state = freshState();

/* ----------------------------- 基础工具 ----------------------------- */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const inBounds = (x, y) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < COLS && y < ROWS;
const cellIndex = (x, y) => y * COLS + x;
const authorById = (id) => state.authors.find((a) => a.id === id) || null;
const authorName = (id) => (authorById(id) || {}).name || id;
const nowTime = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

function addLog(text, by = '系统', kind = 'info') {
  state.seq.log += 1;
  state.log.unshift({ id: `l${state.seq.log}`, at: Date.now(), time: nowTime(), by: by || '匿名编辑', text, kind });
  if (state.log.length > 120) state.log.length = 120;
}

/** 某格当前“可见”的笔迹（跳过已撤稿署名），返回 {a,c} 或 null（空格纸底）。 */
function visibleAt(x, y) {
  if (!inBounds(x, y)) return null;
  const stack = state.cells[cellIndex(x, y)];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const e = stack[i];
    if (!state.withdrawn.includes(e.a)) return { a: e.a, c: e.c };
  }
  return null;
}

function pushEntry(x, y, entry) {
  const idx = cellIndex(x, y);
  state.cells[idx].push(entry);
  state.cellVer[idx] += 1; // 任何落格（原画/转贴）都推进该格版本
}

/** 署名撤稿或恢复都推进其版本号，使“撤稿→恢复”这种回到原样的变化也能被发现。 */
function bumpAuthorVer(authorId) {
  state.authorVer[authorId] = (state.authorVer[authorId] || 0) + 1;
}

function sameCell(a, b) {
  if (a === null || b === null || a === undefined || b === undefined) return (a == null) === (b == null);
  return a.a === b.a && String(a.c).toLowerCase() === String(b.c).toLowerCase();
}

/* --------------------------- 试贴差异计算 --------------------------- */

function findPatch(id) {
  return state.patches.find((p) => p.id === id) || null;
}
function findTrial(id) {
  return state.trials.find((t) => t.id === id) || null;
}
function findPaste(id) {
  return state.pastes.find((p) => p.id === id) || null;
}

/**
 * 计算一个试贴相对“放置基线”的全部变化：
 *  patchChanges —— 贴片快照中因按署名撤稿而变透明的格（含该生在片段里的笔迹）；
 *  targetChanges —— 将要盖住的目标格，当前颜色或署名与放置时基线不同。
 */
function trialDiff(t) {
  const p = findPatch(t.patchId);
  const patchChanges = [];
  const targetChanges = [];
  if (!p) return { patchChanges, targetChanges, conflicts: false };

  for (const [key, cell] of Object.entries(p.cells)) {
    const [lx, ly] = key.split(',').map(Number);
    const tx = t.x + lx;
    const ty = t.y + ly;
    if (state.withdrawn.includes(cell.a)) {
      patchChanges.push({
        key, lx, ly, x: tx, y: ty,
        a: cell.a, name: authorName(cell.a), c: cell.c,
        reason: 'withdrawn',
      });
    }
    const baseline = t.baseline[key] ?? null;
    const current = visibleAt(tx, ty);
    if (!sameCell(baseline, current)) {
      targetChanges.push({
        key, lx, ly, x: tx, y: ty,
        from: baseline ? { a: baseline.a, name: authorName(baseline.a), c: baseline.c } : null,
        to: current ? { a: current.a, name: authorName(current.a), c: current.c } : null,
        reason: 'target-changed',
      });
    }
  }
  return { patchChanges, targetChanges, conflicts: patchChanges.length + targetChanges.length > 0 };
}

/* --------------------- “点击时看到的画面”比对 --------------------- */

/** 只接受形状合法的画面指纹，防止伪造数据影响比对。 */
function sanitizeView(v) {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.epoch !== 'string' || !Number.isInteger(v.x) || !Number.isInteger(v.y)) return null;
  if (!v.patch || typeof v.patch !== 'object' || !v.targets || typeof v.targets !== 'object') return null;
  if (!v.cellV || typeof v.cellV !== 'object' || !v.authorV || typeof v.authorV !== 'object') return null;
  const cellOk = (c) => c === null || (c && typeof c.a === 'string' && validateColor(c.c));
  const verOk = (n) => Number.isInteger(n) && n >= 0;
  for (const [key, c] of Object.entries(v.patch)) {
    if (!/^\d+,\d+$/.test(key) || !cellOk(c)) return null;
  }
  for (const [key, c] of Object.entries(v.targets)) {
    if (!/^\d+,\d+$/.test(key) || !cellOk(c)) return null;
  }
  for (const [key, n] of Object.entries(v.cellV)) {
    if (!/^\d+,\d+$/.test(key) || !verOk(n)) return null;
  }
  for (const [aid, n] of Object.entries(v.authorV)) {
    if (typeof aid !== 'string' || !verOk(n)) return null;
  }
  return {
    epoch: v.epoch, x: v.x, y: v.y,
    patch: v.patch, targets: v.targets, cellV: v.cellV, authorV: v.authorV,
  };
}

/**
 * 比对“点击确认时看到的画面”与服务端当前画面：
 *  moved        —— 试贴被移了位；
 *  patchDrift   —— 贴片可见图案变了（撤稿变透明 / 恢复重现 / 颜色署名换了），
 *                  含“撤稿→恢复”这种内容回到原样、但署名版本已推进的情况；
 *  targetDrift  —— 要盖住的底格换了颜色或署名（按格版本与当前可见内容双重判断）。
 * 贴片透明洞与贴片框外的格子不在指纹内，那里的改动（含版本推进）不会拦截。
 */
function viewDrift(t, view) {
  const p = findPatch(t.patchId);
  const moved = t.x !== view.x || t.y !== view.y;
  const patchDrift = [];
  const targetDrift = [];
  if (!p) return { moved, patchDrift, targetDrift, conflicts: true };

  const keys = new Set([...Object.keys(view.patch), ...Object.keys(p.cells)]);
  for (const key of keys) {
    const [lx, ly] = key.split(',').map(Number);
    const snapshotCell = p.cells[key] ?? null;
    const aid = snapshotCell ? snapshotCell.a : (view.patch[key] || {}).a;
    const afterCell = snapshotCell && !state.withdrawn.includes(snapshotCell.a)
      ? { a: snapshotCell.a, c: snapshotCell.c }
      : null;
    const beforeCell = view.patch[key] ?? null;
    const authorChanged = (state.authorVer[aid] || 0) !== (view.authorV[aid] ?? 0);
    if (authorChanged || !sameCell(beforeCell, afterCell)) {
      const tx = t.x + lx;
      const ty = t.y + ly;
      let reason = 'patch-changed';
      if (beforeCell && !afterCell) reason = 'withdrawn';
      else if (!beforeCell && afterCell) reason = 'restored';
      else if (authorChanged) reason = 'restored'; // 撤稿后又恢复：内容相同但画面曾变化
      patchDrift.push({
        key, lx, ly, x: tx, y: ty,
        a: aid,
        name: authorName(aid),
        c: (afterCell || beforeCell).c,
        from: beforeCell ? { a: beforeCell.a, name: authorName(beforeCell.a), c: beforeCell.c } : null,
        to: afterCell ? { a: afterCell.a, name: authorName(afterCell.a), c: afterCell.c } : null,
        reason,
      });
    }

    // 底格比对用点击画面里的位置；格版本推进或当前可见内容不同都算变化
    const tvx = view.x + lx;
    const tvy = view.y + ly;
    const baseCell = view.targets[key] ?? null;
    const curCell = visibleAt(tvx, tvy);
    const cellChanged = (state.cellVer[cellIndex(tvx, tvy)] || 0) !== (view.cellV[key] ?? 0);
    if (cellChanged || !sameCell(baseCell, curCell)) {
      targetDrift.push({
        key, lx, ly, x: tvx, y: tvy,
        from: baseCell ? { a: baseCell.a, name: authorName(baseCell.a), c: baseCell.c } : null,
        to: curCell ? { a: curCell.a, name: authorName(curCell.a), c: curCell.c } : null,
        reason: 'target-changed',
      });
    }
  }
  const conflicts = moved || patchDrift.length > 0 || targetDrift.length > 0;
  return { moved, patchDrift, targetDrift, conflicts };
}

/** 合并两组变化明细（同 key 同 reason 去重）。 */
function mergeChanges(a, b) {
  const seen = new Set();
  const out = [];
  for (const ch of [...a, ...b]) {
    const tag = `${ch.key}|${ch.reason}`;
    if (!seen.has(tag)) { seen.add(tag); out.push(ch); }
  }
  return out;
}

/** 对外序列化：附带每个试贴的实时差异与序号颜色。 */
function serialize() {
  const trials = state.trials.map((t) => {
    const d = trialDiff(t);
    let patchChanges = d.patchChanges;
    let targetChanges = d.targetChanges;
    let moved = false;
    if (t.awaiting && t.awaitingView) {
      // 等待重新确认期间，差异始终相对“上次点击时看到的画面”标出（含移位/恢复）
      const vd = viewDrift(t, t.awaitingView);
      moved = vd.moved;
      patchChanges = mergeChanges(vd.patchDrift, d.patchChanges);
      targetChanges = mergeChanges(vd.targetDrift, d.targetChanges);
    }
    const { awaitingView, ...rest } = t;
    return {
      ...rest,
      accent: TRIAL_ACCENTS[(t.num - 1) % TRIAL_ACCENTS.length],
      moved,
      conflicts: patchChanges.length + targetChanges.length > 0 || moved,
      patchChanges,
      targetChanges,
    };
  });
  const pastes = state.pastes.map((p) => ({ ...p, num: p.num }));
  return JSON.parse(JSON.stringify({ ...state, trials, pastes }));
}

/* ----------------------------- 操作处理 ----------------------------- */

function validateColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
}

function handleOp(op) {
  const by = typeof op.by === 'string' && op.by.trim() ? op.by.trim().slice(0, 24) : '匿名编辑';

  switch (op.type) {
    case 'reset': {
      state = freshState();
      addLog('画布已清空，重新开始合画（旧画面的确认全部失效）', by, 'reset');
      return { ok: true, reset: true };
    }

    case 'seed': {
      seedDemo(by);
      return { ok: true, seeded: true, epoch: state.epoch };
    }

    case 'rect': {
      const author = authorById(op.authorId);
      if (!author) return { ok: false, status: 400, error: '请先选择一个署名' };
      if (!validateColor(op.color)) return { ok: false, status: 400, error: '颜色格式不正确' };
      let { x, y, w, h } = op;
      x = Number(x); y = Number(y); w = Number(w); h = Number(h);
      if (![x, y, w, h].every(Number.isFinite) || w < 1 || h < 1) {
        return { ok: false, status: 400, error: '矩形范围不正确' };
      }
      const x0 = clamp(Math.floor(x), 0, COLS - 1);
      const y0 = clamp(Math.floor(y), 0, ROWS - 1);
      const x1 = clamp(Math.floor(x + w - 1), 0, COLS - 1);
      const y1 = clamp(Math.floor(y + h - 1), 0, ROWS - 1);
      if (x1 < x0 || y1 < y0) return { ok: false, status: 400, error: '矩形没有覆盖任何格子' };
      const color = op.color.toLowerCase();
      state.seq.rect += 1;
      const rect = {
        id: `r${state.seq.rect}`, num: state.seq.rect,
        a: author.id, name: author.name, c: color,
        x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1,
        by, at: Date.now(),
      };
      state.rects.push(rect);
      for (let yy = y0; yy <= y1; yy += 1) {
        for (let xx = x0; xx <= x1; xx += 1) {
          pushEntry(xx, yy, { a: author.id, c: color, k: 'r', r: rect.id });
        }
      }
      addLog(`${by} 选「${author.name}」画了实心矩形 (${x0},${y0}) ${rect.w}×${rect.h}`, by, 'draw');
      return { ok: true, rect };
    }

    case 'patch': {
      let { x0, y0, x1, y1 } = op;
      x0 = Number(x0); y0 = Number(y0); x1 = Number(x1); y1 = Number(y1);
      if (![x0, y0, x1, y1].every(Number.isInteger)) {
        return { ok: false, status: 400, error: '框选坐标不正确' };
      }
      const ax0 = clamp(Math.min(x0, x1), 0, COLS - 1);
      const ay0 = clamp(Math.min(y0, y1), 0, ROWS - 1);
      const ax1 = clamp(Math.max(x0, x1), 0, COLS - 1);
      const ay1 = clamp(Math.max(y0, y1), 0, ROWS - 1);
      const cells = {};
      let count = 0;
      for (let y = ay0; y <= ay1; y += 1) {
        for (let x = ax0; x <= ax1; x += 1) {
          const v = visibleAt(x, y); // 保留框选时各格“可见”的颜色和署名
          if (v) {
            cells[`${x - ax0},${y - ay0}`] = { a: v.a, c: v.c };
            count += 1;
          }
        }
      }
      if (count === 0) {
        return { ok: false, status: 400, error: '框选区域里只有空格，没有可试贴的花边笔迹' };
      }
      state.seq.patch += 1;
      const patch = {
        id: `p${state.seq.patch}`, num: state.seq.patch,
        x0: ax0, y0: ay0, x1: ax1, y1: ay1,
        w: ax1 - ax0 + 1, h: ay1 - ay0 + 1,
        cells, count, by, at: Date.now(),
      };
      state.patches.push(patch);
      addLog(`${by} 框选了花边片段 #${patch.num}（${patch.w}×${patch.h}，${count} 个有色格）`, by, 'select');
      return { ok: true, patch };
    }

    case 'trial': {
      const p = findPatch(op.patchId);
      if (!p) return { ok: false, status: 404, error: '框选片段不存在' };
      const x = Number(op.x);
      const y = Number(op.y);
      if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, status: 400, error: '目标位置不正确' };
      if (x < 0 || y < 0 || x + p.w > COLS || y + p.h > ROWS) {
        return { ok: false, status: 400, error: '试贴位置超出方格纸范围' };
      }
      const baseline = {};
      for (const key of Object.keys(p.cells)) {
        const [lx, ly] = key.split(',').map(Number);
        const v = visibleAt(x + lx, y + ly);
        baseline[key] = v ? { a: v.a, c: v.c } : null;
      }
      state.seq.trial += 1;
      const trial = {
        id: `t${state.seq.trial}`, num: state.seq.trial,
        patchId: p.id, x, y,
        baseline,
        status: 'active',   // active | confirmed | cancelled
        awaiting: false,    // 确认时发现变化后，整片等待重新确认
        awaitingView: null, // 上次点击确认时的画面指纹（标出差异的基准）
        epoch: state.epoch, // 所属画布纪元：清空/重载后旧确认对同号新试贴无效
        by, at: Date.now(),
        confirmedAt: null, pasteId: null,
      };
      state.trials.push(trial);
      addLog(`${by} 在 (${x},${y}) 放置试贴 #${trial.num}（片段 #${p.num}）`, by, 'trial');
      return { ok: true, trial: serialize().trials.find((t) => t.id === trial.id) };
    }

    case 'move-trial': {
      const t = findTrial(op.id);
      if (!t) return { ok: false, status: 404, error: '试贴不存在' };
      if (t.status !== 'active') return { ok: false, status: 409, error: '该试贴已结束，不能移动' };
      const p = findPatch(t.patchId);
      const x = Number(op.x);
      const y = Number(op.y);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + p.w > COLS || y + p.h > ROWS) {
        return { ok: false, status: 400, error: '试贴位置超出方格纸范围' };
      }
      t.x = x; t.y = y;
      t.awaiting = false; // 重新摆放即重新建立比对基线
      t.awaitingView = null;
      t.baseline = {};
      for (const key of Object.keys(p.cells)) {
        const [lx, ly] = key.split(',').map(Number);
        const v = visibleAt(x + lx, y + ly);
        t.baseline[key] = v ? { a: v.a, c: v.c } : null;
      }
      addLog(`${by} 把试贴 #${t.num} 移到 (${x},${y})`, by, 'trial');
      return { ok: true, trial: serialize().trials.find((tt) => tt.id === t.id) };
    }

    case 'confirm-trial': {
      const t = findTrial(op.id);
      if (!t) return { ok: false, status: 404, error: '试贴不存在' };
      if (t.status !== 'active') return { ok: false, status: 409, error: '该试贴已经处理过，同一张试贴只贴一次' };
      const p = findPatch(t.patchId);
      if (!p) return { ok: false, status: 404, error: '框选片段已丢失' };

      const view = sanitizeView(op.view);
      // 重新载入示例/清空画布后，旧画面对同号的新试贴一律无效
      if (view && view.epoch !== t.epoch) {
        return { ok: false, status: 409, error: '这是重新载入前的旧确认，请按当前画面重新确认' };
      }

      const d = trialDiff(t);
      let vd = null;
      if (view) vd = viewDrift(t, view);

      // 拦截规则：
      //  · 带点击画面（正常前端流程）——每次确认都只以“点击时看到的画面”为准：
      //    试贴移位 / 贴片可见图案变化（撤稿变透明、恢复重现等）/ 底格换颜色或署名
      //    → 整片不贴，标出差异等编辑重新确认。贴片透明洞与框外内容的变化不在
      //    指纹内，照常粘贴。首次确认原有的变化提示与拦截由同一套差异明细给出。
      //  · 无点击画面的旧客户端/脚本——沿用旧语义：首次按放置基线拦截，显式重新确认放行。
      const firstConfirm = !t.awaiting;
      const blockedByView = vd ? vd.conflicts : false;
      const blockedByBaseline = !vd && firstConfirm && !op.reconfirm && d.conflicts;

      if (blockedByView || blockedByBaseline) {
        t.awaiting = true;
        // 每次点击都以该次看到的画面为准：保存最近一次点击的画面，
        // 纸上标记/卡片明细始终相对它标出（直到移位、成功粘贴或取消）。
        if (view) t.awaitingView = view;
        const patchChanges = vd ? mergeChanges(vd.patchDrift, d.patchChanges) : d.patchChanges;
        const targetChanges = vd ? mergeChanges(vd.targetDrift, d.targetChanges) : d.targetChanges;
        const moved = vd ? vd.moved : false;
        const parts = [];
        if (moved) parts.push('试贴已经移了位');
        if (patchChanges.length) parts.push(`贴片有 ${patchChanges.length} 格可见图案变了（撤稿变透明/恢复重现）`);
        if (targetChanges.length) parts.push(`目标区有 ${targetChanges.length} 格换了颜色或署名`);
        const detail = parts.length ? parts.join('；') : '点击确认后画面已被他人改动';
        addLog(`${by} 确认试贴 #${t.num} 时发现变化（${detail}），已标出，整片等待重新确认`, by, 'conflict');
        return {
          ok: true, applied: false, awaiting: true, moved,
          conflicts: { patchChanges, targetChanges, moved },
          trial: serialize().trials.find((tt) => tt.id === t.id),
        };
      }

      // 当前画面与点击时一致（或本就无变化）：按当前有效贴片整片粘贴。
      const wasAwaiting = t.awaiting;
      state.seq.paste += 1;
      const pasteId = `ps${state.seq.paste}`;
      const appliedCells = [];
      let skipped = 0;
      for (const [key, cell] of Object.entries(p.cells)) {
        const [lx, ly] = key.split(',').map(Number);
        const tx = t.x + lx;
        const ty = t.y + ly;
        if (state.withdrawn.includes(cell.a)) { skipped += 1; continue; } // 撤稿笔迹保持透明
        pushEntry(tx, ty, { a: cell.a, c: cell.c, k: 'p', r: pasteId });
        appliedCells.push({ x: tx, y: ty, a: cell.a, c: cell.c });
      }
      const paste = {
        id: pasteId, num: state.seq.paste,
        trialId: t.id, patchId: p.id,
        x: t.x, y: t.y, cells: appliedCells, skipped,
        by, at: Date.now(),
      };
      state.pastes.push(paste);
      t.status = 'confirmed';
      t.awaiting = false;
      t.awaitingView = null;
      t.confirmedAt = Date.now();
      t.pasteId = pasteId;
      addLog(
        `${by} ${op.reconfirm || wasAwaiting ? '重新确认并' : ''}粘贴了试贴 #${t.num} → 转贴 #${paste.num}，落格 ${appliedCells.length} 个${skipped ? `，撤稿透明跳过 ${skipped} 格` : ''}`,
        by, 'paste',
      );
      return { ok: true, applied: true, pasteId, paste: { ...paste, num: paste.num } };
    }

    case 'cancel-trial': {
      const t = findTrial(op.id);
      if (!t) return { ok: false, status: 404, error: '试贴不存在' };
      if (t.status === 'active') {
        t.status = 'cancelled';
        t.awaiting = false;
        t.awaitingView = null;
        addLog(`${by} 取消了试贴 #${t.num}`, by, 'cancel');
      }
      return { ok: true };
    }

    case 'withdraw': {
      const author = authorById(op.authorId);
      if (!author) return { ok: false, status: 400, error: '署名不存在' };
      if (!state.withdrawn.includes(author.id)) {
        state.withdrawn.push(author.id);
        state.withdrawals.push({ authorId: author.id, name: author.name, by, at: Date.now() });
        bumpAuthorVer(author.id);
        addLog(`按署名撤稿「${author.name}」：原画、历次转贴与待贴图案中该生笔迹全部变透明（含被遮住部分），各露出底画`, by, 'withdraw');
      }
      return { ok: true, withdrawn: [...state.withdrawn] };
    }

    case 'restore': {
      const author = authorById(op.authorId);
      if (!author) return { ok: false, status: 400, error: '署名不存在' };
      const wasWithdrawn = state.withdrawn.includes(author.id);
      state.withdrawn = state.withdrawn.filter((id) => id !== author.id);
      if (wasWithdrawn) bumpAuthorVer(author.id);
      addLog(`恢复了署名「${author.name}」的笔迹显示`, by, 'restore');
      return { ok: true, withdrawn: [...state.withdrawn] };
    }

    default:
      return { ok: false, status: 400, error: `未知操作：${op.type}` };
  }
}

/* ----------------------------- 示例场景 ----------------------------- */

function seedDemo(by) {
  state = freshState();
  addLog(`载入示例花边场景（${by}）`, by, 'seed');
  const run = (op) => {
    const r = handleOp({ ...op, by });
    if (!r.ok) throw new Error(r.error);
    return r;
  };
  // 顶部一条合作花边：林小满画主波浪（实心矩形拼出的花边带）
  const a1 = 'a1', a2 = 'a2', a3 = 'a3', a4 = 'a4';
  run({ type: 'rect', authorId: a1, color: '#e85d75', x: 2, y: 3, w: 18, h: 2 });
  run({ type: 'rect', authorId: a1, color: '#e85d75', x: 4, y: 1, w: 2, h: 2 });
  run({ type: 'rect', authorId: a1, color: '#e85d75', x: 10, y: 1, w: 2, h: 2 });
  run({ type: 'rect', authorId: a1, color: '#e85d75', x: 16, y: 1, w: 2, h: 2 });
  // 陈墨在右边补一段蓝花边
  run({ type: 'rect', authorId: a2, color: '#2f6fed', x: 22, y: 3, w: 14, h: 2 });
  run({ type: 'rect', authorId: a2, color: '#2f6fed', x: 24, y: 1, w: 2, h: 2 });
  run({ type: 'rect', authorId: a2, color: '#2f6fed', x: 32, y: 1, w: 2, h: 2 });
  // 苏晓的绿叶把林小满一段盖住（用于演示“被遮住的部分”撤稿后露出底画）
  run({ type: 'rect', authorId: a3, color: '#2fa866', x: 8, y: 3, w: 4, h: 2 });
  // 周野在下方画另一条花边
  run({ type: 'rect', authorId: a4, color: '#f0a020', x: 6, y: 18, w: 20, h: 2 });
  run({ type: 'rect', authorId: a4, color: '#f0a020', x: 8, y: 16, w: 2, h: 2 });
  run({ type: 'rect', authorId: a4, color: '#f0a020', x: 22, y: 16, w: 2, h: 2 });
  // 把左侧红粉花边框选并试贴到右下方（保留快照）
  const p1 = run({ type: 'patch', x0: 1, y0: 0, x1: 19, y1: 6 }).patch;
  run({ type: 'trial', patchId: p1.id, x: 20, y: 12 });
  // 同位置再排队一个来自蓝色片段的试贴，演示同位置同时预览/排队
  const p2 = run({ type: 'patch', x0: 21, y0: 0, x1: 36, y1: 6 }).patch;
  run({ type: 'trial', patchId: p2.id, x: 20, y: 12 });
  addLog('示例已就绪：可点「按署名撤稿」选择林小满，观察原画、转贴与待贴中的变化', '系统', 'seed');
}

/* ----------------------------- SSE 与 HTTP ----------------------------- */

const sseClients = new Set();

function presenceList() {
  const seen = new Map();
  for (const c of sseClients) {
    const key = c.name || '匿名编辑';
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  return [...seen.entries()].map(([name, count]) => ({ name, count }));
}

function sseSend(client, obj) {
  try {
    client.res.write(`data: ${JSON.stringify(obj)}\n\n`);
  } catch {
    sseClients.delete(client);
  }
}

function broadcast(obj) {
  for (const c of sseClients) sseSend(c, obj);
}

function broadcastState() {
  broadcast({ type: 'state', state: serialize(), rev: state.rev });
  broadcast({ type: 'presence', presence: presenceList() });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ttc': 'font/collection',
};

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
    return;
  }
  try {
    const data = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache, must-revalidate',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, app: state.app, rev: state.rev, cols: COLS, rows: ROWS, time: Date.now() }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, state: serialize() }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      const name = (url.searchParams.get('name') || '匿名编辑').slice(0, 24);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const client = { id: crypto.randomUUID(), res, name };
      sseClients.add(client);
      sseSend(client, { type: 'hello', state: serialize(), presence: presenceList() });
      broadcast({ type: 'presence', presence: presenceList() });
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* ignore */ }
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(client);
        broadcast({ type: 'presence', presence: presenceList() });
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/op') {
      let op;
      try {
        op = await readBody(req);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
        return;
      }
      const result = handleOp(op);
      if (result.ok) {
        state.rev += 1;
        const payload = { ...result, state: serialize(), rev: state.rev };
        res.writeHead(result.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(payload));
        // 让其他编辑端与本端的 SSE 订阅者拿到最新状态
        broadcastState();
      } else {
        res.writeHead(result.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: result.error }));
      }
      return;
    }

    if (req.method === 'GET') {
      await serveStatic(req, res, pathname);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '服务器内部错误' }));
    }
  }
});

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
server.listen(PORT, HOST, () => {
  console.log('========================================================');
  console.log('  校刊花边 · 双人方格拼贴协作页已启动');
  console.log(`  本机访问:   http://localhost:${PORT}/`);
  console.log(`  局域网访问: http://<本机IP>:${PORT}/ （两位编辑各开一台电脑）`);
  console.log(`  健康检查:   http://localhost:${PORT}/api/health`);
  console.log('========================================================');
});
