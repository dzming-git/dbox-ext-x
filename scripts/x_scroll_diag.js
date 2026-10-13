// X 首页滚动抖动诊断（挂在真实面板上观测，不改页面逻辑）
//
// 背景：面板的虚拟列表在"视口之上"会改累计高度（占位→真实卡、图片二次撑高），
// 需要有人把它补偿回来，否则正在看的内容会被顶走 = 用户感知的"位置轻轻跳一下"。
// 现在有两个可能动手的人：浏览器**原生 scroll anchoring** 与面板自己的 lsApply。
// 这个脚本回答两件事：
//   1) 快速滚动期间，到底是谁在改 scrollTop（含调用栈）
//   2) 面板补偿器的计数（window.__dboxScrollDiag）：补了几次、漏补几次、单次最大多少
//
// 用法：
//   node x_scroll_diag.js                     # 保持面板现状
//   AB_MODE=anchor node x_scroll_diag.js      # 强制**开启**原生锚定（= 改动前的世界）
//   AB_MODE=none   node x_scroll_diag.js      # 强制**关闭**原生锚定（= 改动后的世界）
// 需要环境变量 X_E2E_PASS（登录用），可选 PX_BASE 指定前端地址。
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const LIB = require('./x_e2e_lib.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = process.env.PX_BASE || 'https://192.168.1.104:5173';
const MODE = process.env.AB_MODE || 'as-is';

// 在面板 frame 内安装探针
function install(mode) {
  const el = document.getElementById('view-browse');
  if (!el) return 'no #view-browse';

  if (mode === 'anchor' || mode === 'none') {
    const st = document.createElement('style');
    st.id = 'diag-anchor-override';
    st.textContent = `#view-browse{overflow-anchor:${mode === 'none' ? 'none' : 'auto'} !important}`;
    document.head.appendChild(st);
  }
  const effAnchor = getComputedStyle(el).overflowAnchor;

  // scrollTop 写入探针：getter 必须读**真实值**（浏览器内部滚动不经过 setter，
  // 用缓存会把读数弄错 —— 第一版就栽在这）。
  const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  window.__writes = [];
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get() { return d.get.call(el); },
    set(val) {
      const from = d.get.call(el);
      d.set.call(el, val);
      const to = d.get.call(el);
      window.__writes.push({
        t: Math.round(performance.now()), from: Math.round(from), to: Math.round(to),
        delta: Math.round(to - from),
        stack: (new Error().stack || '').split('\n').slice(1, 4).map((s) => s.trim()),
      });
      if (window.__writes.length > 300) window.__writes.shift();
    },
  });

  // 每帧采样：真实 scrollTop + scrollHeight（布局变动量）
  window.__frames = [];
  const tick = () => {
    const cont = document.getElementById('view-browse');
    if (cont) {
      window.__frames.push({ t: Math.round(performance.now()), top: Math.round(d.get.call(cont)), scrollH: cont.scrollHeight });
      if (window.__frames.length > 900) window.__frames.shift();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  if (window.__dboxScrollDiag && window.__dboxScrollDiag.reset) window.__dboxScrollDiag.reset();
  return 'ok（overflow-anchor: ' + effAnchor + '；计数器: ' + (window.__dboxScrollDiag ? '有' : '无') + '）';
}

const state = () => {
  const l = document.getElementById('br-list');
  const sc = document.getElementById('view-browse');
  return {
    children: l ? l.children.length : -1,
    cards: l ? l.querySelectorAll('.bm-card').length : -1,
    scrollH: sc ? sc.scrollHeight : -1,
    top: sc ? Math.round(sc.scrollTop) : -1,
  };
};

(async () => {
  const tok = await LIB.login(process.env.X_E2E_USER || 'root', process.env.X_E2E_PASS);
  const { browser, page } = await LIB.openBrowser(tok, { mobile: false, headless: true, channel: 'chromium' });
  try {
    await page.setViewportSize({ width: 1280, height: 860 });
    const f = await LIB.openPanel(page, '#/browse');
    if (!f) { console.log('  没找到面板'); process.exit(1); }
    await sleep(5000);

    // 首次加载常常是空的（接口已回但列表没填充），先点一次刷新
    let st = await f.evaluate(state);
    if (st.cards < 3) {
      await f.evaluate(() => { const b = document.getElementById('tb-refresh'); if (b) b.click(); });
      for (let i = 0; i < 10 && st.cards < 3; i++) { await sleep(2000); st = await f.evaluate(state); }
    }
    if (st.cards < 3) { console.log('  内容不可用，放弃：' + JSON.stringify(st)); process.exit(1); }

    console.log('=== 模式 ' + MODE + ' ===');
    console.log('  列表: ' + JSON.stringify(st));
    console.log('  探针: ' + await f.evaluate(install, MODE));
    await sleep(600);

    const before = await f.evaluate(() => ({
      top: document.getElementById('view-browse').scrollTop,
      scrollH: document.getElementById('view-browse').scrollHeight,
    }));

    // 用户视角的"快速阅览"：连续真实滚轮。
    // ROUNDS>1（或 SOAK=1）时做多轮"快滚 + 停顿"，用来让后台刷新/RO 有机会介入
    // —— 短窗口（2.6s）会漏掉这类低频但影响大的事件。
    const ROUNDS = parseInt(process.env.ROUNDS || (process.env.SOAK ? '6' : '1'), 10);
    await page.mouse.move(640, 430);
    const t0 = Date.now();
    let wheels = 0;
    for (let r = 0; r < ROUNDS; r++) {
      for (let i = 0; i < 16; i++) { await page.mouse.wheel(0, 900); wheels++; await sleep(45); }
      await sleep(ROUNDS > 1 ? 2500 : 1600);
    }
    const userIntent = wheels * 900;

    const out = await f.evaluate(() => ({
      frames: window.__frames, writes: window.__writes,
      diag: window.__dboxScrollDiag || null,
    }));
    const end = await f.evaluate(state);
    console.log(`  快滚 ${ROUNDS} 轮 / ${Date.now() - t0}ms / ${userIntent}px 意图；真实 scrollTop ${Math.round(before.top)} → ${end.top}`);
    console.log(`  滚动期间 scrollHeight: ${before.scrollH} → ${end.scrollH}（变动 ${end.scrollH - before.scrollH}px，越大越容易抖）`);

    console.log(`\n  程序化 scrollTop 写入 ${out.writes.length} 次`);
    const byFn = {};
    out.writes.forEach((w) => {
      const key = (w.stack.find((s) => /panel\.html|srcdoc/.test(s)) || w.stack[0] || '?').replace(/.*?(panel\.html|srcdoc):(\d+).*/, '$1:$2');
      const e = byFn[key] || { n: 0, sum: 0, max: 0 };
      e.n++; e.sum += Math.abs(w.delta); e.max = Math.max(e.max, Math.abs(w.delta));
      byFn[key] = e;
    });
    Object.entries(byFn).sort((a, b) => b[1].sum - a[1].sum).forEach(([k, v]) =>
      console.log(`    ${k.padEnd(28)} n=${String(v.n).padEnd(3)} 累计=${String(v.sum).padEnd(5)} 单次最大=${v.max}`));
    if (!out.writes.length) console.log('    （无）');

    if (out.diag) {
      const D = out.diag;
      console.log('\n  --- 补偿器计数 window.__dboxScrollDiag ---');
      console.log(`    lsCompensate: 调用 ${D.lsCompensate.calls}，被状态门挡掉 ${D.lsCompensate.skippedState}`);
      console.log(`    lsSample    : 调用 ${D.lsSample.calls}，取不到基准 ${D.lsSample.nullSnap}`);
      console.log(`    lsApply     : 调用 ${D.lsApply.calls}，实际补了 ${D.lsApply.applied} 次，`
        + `漏补(基准卡已回收) ${D.lsApply.skippedNoBase} 次，无基准 ${D.lsApply.skippedNoSnap} 次`);
      console.log(`                  累计补偿 ${D.lsApply.sumDelta}px，单次最大 ${D.lsApply.maxDelta}px`);
      const miss = D.lsApply.skippedNoBase;
      console.log(`\n  → 漏补 ${miss} 次${miss ? '：这些位移**没人补**，就是"跳一下"的直接来源' : '（本次没有漏补）'}`);
    } else {
      console.log('\n  （面板还没有 __dboxScrollDiag 计数器 —— 请确认已更新 ui/panel.html）');
    }
  } catch (e) {
    console.log('  失败: ' + String(e.message).split('\n')[0]);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
