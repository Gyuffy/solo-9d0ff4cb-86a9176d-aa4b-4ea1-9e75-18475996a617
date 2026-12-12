/**
 * 端到端语义冒烟测试（零依赖）：
 *   node test/api-smoke.mjs
 * 会自行在 8123 端口启动 server.js，跑完所有关键场景后退出。
 */
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.env.SMOKE_VERBOSE && process.stdout.write(`[server] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[server-err] ${d}`));

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`  ✓ ${name}`); })
    .catch((err) => {
      console.error(`  ✗ ${name}\n    ${err?.stack || err}`);
      server.kill('SIGKILL');
      process.exit(1);
    });
}

async function waitHealthy(tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not become healthy');
}

async function api(op) {
  const r = await fetch(`${BASE}/api/op`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...op, by: '冒烟测试编辑' }),
  });
  const data = await r.json();
  if (!r.ok || data.ok === false) throw new Error(`op ${op.type} failed: ${data.error || r.status}`);
  return data;
}
async function getState() {
  const r = await fetch(`${BASE}/api/state`);
  return (await r.json()).state;
}
const cell = (s, x, y) => s.cells[y * s.cols + x];
const visible = (s, x, y) => {
  const st = cell(s, x, y);
  for (let i = st.length - 1; i >= 0; i -= 1) if (!s.withdrawn.includes(st[i].a)) return st[i];
  return null;
};
/* 复现前端 buildTrialView：按当前状态生成“点击时看到的画面”指纹。 */
function viewOf(s, trialId) {
  const t = s.trials.find((x) => x.id === trialId);
  const p = s.patches.find((x) => x.id === t.patchId);
  const patch = {};
  const targets = {};
  const cellV = {};
  const authorV = {};
  for (const [key, c] of Object.entries(p.cells)) {
    const [lx, ly] = key.split(',').map(Number);
    const tx = t.x + lx;
    const ty = t.y + ly;
    patch[key] = s.withdrawn.includes(c.a) ? null : { a: c.a, c: c.c };
    targets[key] = visible(s, tx, ty);
    cellV[key] = s.cellVer[ty * s.cols + tx] || 0;
    authorV[c.a] = s.authorVer[c.a] || 0;
  }
  return { epoch: s.epoch, x: t.x, y: t.y, patch, targets, cellV, authorV };
}
async function confirmWithView(id, reconfirm = false) {
  const s = await getState();
  return api({ type: 'confirm-trial', id, reconfirm, view: viewOf(s, id) });
}

async function main() {
  await waitHealthy();
  console.log('健康检查与静态页');
  await check('GET /api/health 返回 ok', async () => {
    const r = await fetch(`${BASE}/api/health`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  });
  await check('GET / 返回 index.html', async () => {
    const r = await fetch(`${BASE}/`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /校刊花边/);
    assert.match(html, /框选试贴/);
    assert.match(html, /署名撤稿/);
  });
  await check('静态资源 app.js / styles.css 可访问', async () => {
    assert.equal((await fetch(`${BASE}/app.js`)).status, 200);
    assert.equal((await fetch(`${BASE}/styles.css`)).status, 200);
  });

  console.log('基础绘制与署名');
  await api({ type: 'reset' });
  await check('画实心矩形写入叠栈，点格可见署名/颜色', async () => {
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 2, y: 3, w: 4, h: 2 });
    const s = await getState();
    const v = visible(s, 3, 3);
    assert.ok(v, '格子应有可见笔迹');
    assert.equal(v.a, 'a1');
    assert.equal(v.c, '#e85d75');
    assert.equal(cell(s, 2, 3).length, 1);
  });
  await check('后画的矩形盖住旧笔迹，但旧记录仍在叠栈中（被遮住部分可追溯）', async () => {
    await api({ type: 'rect', authorId: 'a2', color: '#2f6fed', x: 3, y: 3, w: 2, h: 2 });
    const s = await getState();
    assert.equal(visible(s, 3, 3).a, 'a2', '顶层应为陈墨');
    const stack = cell(s, 3, 3);
    assert.equal(stack.length, 2, '叠栈保留两层');
    assert.equal(stack[0].a, 'a1', '底层仍是林小满被遮住的笔迹');
  });

  console.log('框选快照与试贴排队');
  let patchId, trial1, trial2;
  await check('框选保留各格可见颜色与署名，空格不入快照', async () => {
    const data = await api({ type: 'patch', x0: 1, y0: 2, x1: 6, y1: 5 });
    patchId = data.patch.id;
    assert.ok(data.patch.count >= 4);
    const s = await getState();
    const p = s.patches.find((x) => x.id === patchId);
    // (3,3) 可见顶层是 a2 蓝，快照必须记 a2 而非被盖的 a1
    assert.deepEqual(p.cells['2,1'], { a: 'a2', c: '#2f6fed' });
    // 纯空格局部坐标不存在
    assert.equal(p.cells['0,0'], undefined);
  });
  await check('同一位置可创建多个试贴（排队 + 同时预览的数据基础）', async () => {
    const d1 = await api({ type: 'trial', patchId, x: 20, y: 20 });
    const d2 = await api({ type: 'trial', patchId, x: 20, y: 20 });
    trial1 = d1.trial.id; trial2 = d2.trial.id;
    assert.notEqual(trial1, trial2);
    const s = await getState();
    const ts = s.trials.filter((t) => t.status === 'active');
    assert.equal(ts.length, 2);
    const t = s.trials.find((x) => x.id === trial1);
    assert.deepEqual(t.baseline['2,1'], null, '目标处初始为空，基线为空');
  });

  console.log('按署名撤稿（不等试贴结束）');
  await check('撤稿 a1 后：原画未被盖处变纸底，被 a2 盖住处仍显示 a2，叠栈记录保留', async () => {
    await api({ type: 'withdraw', authorId: 'a1' });
    const s = await getState();
    assert.ok(s.withdrawn.includes('a1'));
    assert.equal(visible(s, 2, 3), null, '林小满未被盖的格子应透明露纸底');
    assert.equal(visible(s, 5, 4), null, '林小满矩形右下列（未被陈墨覆盖）也应透明');
    assert.equal(visible(s, 4, 4).a, 'a2', '(4,4) 被陈墨盖住，撤林小满后仍露出陈墨');
    assert.equal(visible(s, 3, 3).a, 'a2', '被陈墨盖住的位置仍露出陈墨');
    assert.equal(cell(s, 3, 3)[0].a, 'a1', '被遮住的林小满记录仍在');
  });
  await check('待贴图案中该生笔迹同步变透明，并被计入贴片变化', async () => {
    const s = await getState();
    const t = s.trials.find((x) => x.id === trial1);
    assert.ok(t.patchChanges.length > 0, '试贴应报告贴片内因撤稿消失的格');
    assert.ok(t.patchChanges.some((c) => c.a === 'a1'));
    // 补丁里 a2 的格不受影响
    assert.ok(!t.patchChanges.some((c) => c.a === 'a2'));
  });

  console.log('确认粘贴的变化拦截与重新确认');
  await check('首次确认发现变化 → 不落片，返回冲突并置“整片等待重新确认”', async () => {
    // 不带点击画面（兼容旧客户端/脚本）时，保留首次确认原有的基线拦截规则
    const r = await fetch(`${BASE}/api/op`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'confirm-trial', id: trial1, by: '测试编辑' }),
    });
    const d = await r.json();
    assert.equal(d.ok, true);
    assert.equal(d.applied, false);
    assert.equal(d.awaiting, true);
    assert.ok(d.conflicts.patchChanges.length > 0);
    const s = await getState();
    const t = s.trials.find((x) => x.id === trial1);
    assert.equal(t.awaiting, true);
    assert.equal(t.status, 'active');
    assert.equal(s.pastes.length, 0, '拦截时不应产生转贴');
  });
  await check('重新确认时画面没再变 → 整片粘贴；撤稿格跳过保持透明，其余格落底', async () => {
    const d = await confirmWithView(trial1, true);
    assert.equal(d.applied, true);
    const s = await getState();
    assert.equal(s.pastes.length, 1);
    const paste = s.pastes[0];
    assert.ok(paste.skipped > 0, '应有撤稿格被跳过');
    for (const c of paste.cells) assert.notEqual(c.a, 'a1', '落片格不得含已撤稿署名');
    // 目标 (20+2,20+1) 对应快照中的 a2 格
    assert.equal(visible(s, 22, 21).a, 'a2');
    // 被跳过的 a1 贴片格（局部 (1,1) → 目标 (21,21)）保持纸底
    assert.equal(visible(s, 21, 21), null, '撤稿格在重新确认粘贴时必须跳过、保持透明');
    // 映射到无贴片格的角点自然为纸底
    assert.equal(visible(s, 20, 20), null);
    const t = s.trials.find((x) => x.id === trial1);
    assert.equal(t.status, 'confirmed');
  });
  await check('另一个同位置试贴仍可独立确认（排队互不阻塞）', async () => {
    // 同位置第二个试贴与第一个互不阻塞；无画面指纹的重新确认沿用旧语义放行
    const d = await api({ type: 'confirm-trial', id: trial2, reconfirm: true });
    assert.equal(d.applied, true);
    const s = await getState();
    assert.equal(s.pastes.length, 2);
  });

  console.log('目标格颜色/署名变化检测与“其余改动不影响”');
  await api({ type: 'reset' });
  await check('目标格被他人换色/换署名 → targetChanges 拦截', async () => {
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 2, h: 2 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 1, y1: 1 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    const viewBefore = viewOf(await getState(), t.id); // 点击时看到的底格还是空的
    await api({ type: 'rect', authorId: 'a3', color: '#2fa866', x: 10, y: 10, w: 1, h: 1 });
    const s1 = await getState();
    const tv = s1.trials.find((x) => x.id === t.id);
    assert.equal(tv.targetChanges.length, 1);
    assert.equal(tv.targetChanges[0].from, null);
    assert.equal(tv.targetChanges[0].to.a, 'a3');
    const blocked = await api({ type: 'confirm-trial', id: t.id, view: viewBefore }); // 第一次必拦截
    assert.equal(blocked.applied, false);
    assert.equal(blocked.conflicts.targetChanges[0].to.a, 'a3');
    const ok = await confirmWithView(t.id, true);
    assert.equal(ok.applied, true);
    const s2 = await getState();
    assert.equal(visible(s2, 10, 10).a, 'a1', '重新确认后贴片覆盖目标');
  });
  await check('变化发生在贴片范围之外 → 不影响粘贴', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 2, h: 2 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 1, y1: 1 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    await api({ type: 'rect', authorId: 'a2', color: '#2f6fed', x: 30, y: 20, w: 3, h: 3 });
    const s = await getState();
    const tv = s.trials.find((x) => x.id === t.id);
    assert.equal(tv.conflicts, false);
    const d = await confirmWithView(t.id);
    assert.equal(d.applied, true);
  });
  await check('移动试贴会重建基线，移到干净位置可直接确认', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 2, h: 2 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 1, y1: 1 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    await api({ type: 'rect', authorId: 'a3', color: '#2fa866', x: 10, y: 10, w: 1, h: 1 });
    const moved = await api({ type: 'move-trial', id: t.id, x: 20, y: 20 });
    assert.equal(moved.trial.conflicts, false);
    const d = await confirmWithView(t.id);
    assert.equal(d.applied, true);
  });
  await check('取消试贴后不能再确认', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 5, y: 5 })).trial;
    await api({ type: 'cancel-trial', id: t.id });
    const r = await fetch(`${BASE}/api/op`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'confirm-trial', id: t.id }),
    });
    assert.equal(r.status, 409);
  });

  console.log('每次确认以点击时画面为准（撤稿恢复 / 移位 / 底格漂移 / 透明洞与框外）');
  await check('撤稿后首次确认拦截；恢复请求先到时，重新确认仍被拦截（题面场景）', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a3', color: '#2fa866', x: 0, y: 0, w: 2, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 1, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    const clickView = viewOf(await getState(), t.id); // 甲点“确认粘贴”时看到的画面（苏晓还在）
    await api({ type: 'withdraw', authorId: 'a3' });  // 苏晓撤稿：贴片 2 格变透明
    const first = await api({ type: 'confirm-trial', id: t.id, view: clickView });
    assert.equal(first.applied, false);
    assert.equal(first.awaiting, true);
    assert.equal(first.conflicts.patchChanges.length, 2);
    assert.equal((await getState()).pastes.length, 0, '拦截期间不得落片');
    // 乙在甲点“重新确认并粘贴”之前恢复苏晓笔迹
    await api({ type: 'restore', authorId: 'a3' });
    // 甲仍按上一次点击时的画面重新确认 → 恢复已让画面变化，必须再次拦截
    const stale = await api({ type: 'confirm-trial', id: t.id, reconfirm: true, view: clickView });
    assert.equal(stale.applied, false, '恢复使点击画面失效，必须再次拦截而不是贴上');
    assert.equal(stale.awaiting, true);
    assert.ok(stale.conflicts.patchChanges.some((c) => c.reason === 'restored'));
    assert.equal((await getState()).pastes.length, 0);
    // 甲按当前画面重新确认 → 这次才贴上
    const again = await confirmWithView(t.id, true);
    assert.equal(again.applied, true);
    const s = await getState();
    assert.equal(visible(s, 10, 10).a, 'a3');
    assert.equal(visible(s, 11, 10).a, 'a3');
  });
  await check('点击之后试贴被移位 → 整片不贴并标 moved，重新确认按新位置贴', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    const s0 = await getState();
    const oldView = viewOf(s0, t.id);
    await api({ type: 'move-trial', id: t.id, x: 22, y: 22 });
    const blocked = await api({ type: 'confirm-trial', id: t.id, view: oldView });
    assert.equal(blocked.applied, false);
    assert.equal(blocked.moved, true);
    assert.equal((await getState()).pastes.length, 0);
    const ok = await confirmWithView(t.id, true);
    assert.equal(ok.applied, true);
    const s = await getState();
    assert.equal(visible(s, 22, 22).a, 'a1', '应贴到移动后的新位置');
    assert.equal(visible(s, 10, 10), null, '旧位置不应有图案');
  });
  await check('两次确认之间底格换了署名 → targetDrift 拦截并标出 from→to', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    const s0 = await getState();
    const oldView = viewOf(s0, t.id);
    await api({ type: 'rect', authorId: 'a4', color: '#f0a020', x: 10, y: 10, w: 1, h: 1 });
    const blocked = await api({ type: 'confirm-trial', id: t.id, view: oldView });
    assert.equal(blocked.applied, false);
    assert.equal(blocked.conflicts.targetChanges.length, 1);
    assert.equal(blocked.conflicts.targetChanges[0].to.a, 'a4');
    const ok = await confirmWithView(t.id, true);
    assert.equal(ok.applied, true);
    assert.equal(visible(await getState(), 10, 10).a, 'a1');
  });
  await check('只改透明洞底画或贴片框外内容 → 不拦截，照常粘贴', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 }); // 快照只含 (0,0)
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 1, y1: 1 })).patch;
    assert.equal(p.count, 1, '快照里只有 1 个有色格，(1,1) 是透明洞');
    const t = (await api({ type: 'trial', patchId: p.id, x: 10, y: 10 })).trial;
    const s0 = await getState();
    const oldView = viewOf(s0, t.id);
    // 透明洞 (11,11) 与框外格 (30,20) 的改动都不该拦截
    await api({ type: 'rect', authorId: 'a2', color: '#2f6fed', x: 11, y: 11, w: 1, h: 1 });
    await api({ type: 'rect', authorId: 'a2', color: '#2f6fed', x: 30, y: 20, w: 2, h: 2 });
    const d = await api({ type: 'confirm-trial', id: t.id, view: oldView });
    assert.equal(d.applied, true, '透明洞与框外变化不拦截');
    const s = await getState();
    assert.equal(visible(s, 10, 10).a, 'a1');
    assert.equal(visible(s, 11, 11).a, 'a2', '透明洞底画保留，贴片不遮底');
  });
  await check('两人同时改稿：他人在无关格持续作画，不影响这张试贴确认', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 12, y: 12 })).trial;
    const clickView = viewOf(await getState(), t.id);
    // 另一位编辑在贴片范围外连续画了好几笔
    await api({ type: 'rect', authorId: 'a2', color: '#2f6fed', x: 30, y: 0, w: 4, h: 2 });
    await api({ type: 'rect', authorId: 'a4', color: '#f0a020', x: 0, y: 24, w: 5, h: 2 });
    await api({ type: 'rect', authorId: 'a5', color: '#8b5cf6', x: 33, y: 20, w: 2, h: 2 });
    const d = await api({ type: 'confirm-trial', id: t.id, view: clickView });
    assert.equal(d.applied, true, '框外的协作改动不应拦截粘贴');
    const s = await getState();
    assert.equal(visible(s, 12, 12).a, 'a1');
  });
  await check('清空/重载示例后，旧画面对同号新试贴无效（409），按新画面可正常贴', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p1 = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t1 = (await api({ type: 'trial', patchId: p1.id, x: 5, y: 5 })).trial;
    const oldState = await getState();
    const oldEpoch = oldState.epoch;
    const staleView = viewOf(oldState, t1.id);
    await api({ type: 'seed' }); // 重载示例：纪元换新，新试贴序号又从 t1 开始
    const seeded = await getState();
    assert.notEqual(seeded.epoch, oldEpoch);
    const newT1 = seeded.trials.find((x) => x.num === 1);
    assert.ok(newT1 && newT1.id === t1.id, '同号但已是另一张试贴');
    const r = await fetch(`${BASE}/api/op`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'confirm-trial', id: t1.id, by: '测试编辑', view: staleView }),
    });
    assert.equal(r.status, 409, '旧确认对同号新试贴必须失效');
    const ok = await confirmWithView(newT1.id);
    assert.equal(ok.applied, true);
  });
  await check('同一张试贴只贴一次：重复确认返回 409，不产生第二个转贴', async () => {
    await api({ type: 'reset' });
    await api({ type: 'rect', authorId: 'a1', color: '#e85d75', x: 0, y: 0, w: 1, h: 1 });
    const p = (await api({ type: 'patch', x0: 0, y0: 0, x1: 0, y1: 0 })).patch;
    const t = (await api({ type: 'trial', patchId: p.id, x: 7, y: 7 })).trial;
    const first = await confirmWithView(t.id);
    assert.equal(first.applied, true);
    const r = await fetch(`${BASE}/api/op`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'confirm-trial', id: t.id, reconfirm: true }),
    });
    assert.equal(r.status, 409);
    const s = await getState();
    assert.equal(s.pastes.length, 1);
    assert.equal(s.trials.find((x) => x.id === t.id).status, 'confirmed');
  });

  console.log('SSE 实时推送');
  await check('SSE 连接会推送 hello 与后续 state', async () => {
    const got = await new Promise((resolve, reject) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => { ctrl.abort(); reject(new Error('SSE timeout')); }, 5000);
      fetch(`${BASE}/api/events?name=smoke`, { signal: ctrl.signal })
        .then(async (r) => {
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          let hello = false;
          const readLoop = async () => {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const frames = buf.split('\n\n');
              buf = frames.pop();
              for (const f of frames) {
                const line = f.split('\n').find((l) => l.startsWith('data: '));
                if (!line) continue;
                const msg = JSON.parse(line.slice(6));
                if (msg.type === 'hello') hello = true;
                if (msg.type === 'state' && hello) { clearTimeout(timer); ctrl.abort(); resolve(true); return; }
              }
            }
          };
          readLoop().catch(reject);
          await api({ type: 'rect', authorId: 'a4', color: '#f0a020', x: 1, y: 1, w: 1, h: 1 });
        })
        .catch((e) => { if (e.name !== 'AbortError') reject(e); });
    });
    assert.equal(got, true);
  });

  console.log(`\n全部 ${passed} 项冒烟检查通过 ✅`);
  server.kill('SIGTERM');
  setTimeout(() => process.exit(0), 200);
}

main().catch((err) => {
  console.error(err);
  server.kill('SIGKILL');
  process.exit(1);
});
