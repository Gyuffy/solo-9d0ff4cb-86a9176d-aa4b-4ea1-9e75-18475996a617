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
  await check('重新确认 → 整片粘贴；撤稿格跳过保持透明，其余格落底', async () => {
    const d = await api({ type: 'confirm-trial', id: trial1, reconfirm: true });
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
    await api({ type: 'rect', authorId: 'a3', color: '#2fa866', x: 10, y: 10, w: 1, h: 1 });
    const s1 = await getState();
    const tv = s1.trials.find((x) => x.id === t.id);
    assert.equal(tv.targetChanges.length, 1);
    assert.equal(tv.targetChanges[0].from, null);
    assert.equal(tv.targetChanges[0].to.a, 'a3');
    const blocked = await api({ type: 'confirm-trial', id: t.id }); // 第一次必拦截
    assert.equal(blocked.applied, false);
    const ok = await api({ type: 'confirm-trial', id: t.id, reconfirm: true });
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
    const d = await api({ type: 'confirm-trial', id: t.id });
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
    const d = await api({ type: 'confirm-trial', id: t.id });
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
