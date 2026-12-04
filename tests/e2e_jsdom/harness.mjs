/* 页面级并发演练（jsdom 驱动真实 index.html + 真实 app.js + 真实 Flask 服务）。
 *
 * 运行（Node 18+）：
 *   cd tests/e2e_jsdom
 *   npm install jsdom@24          # 仅本演练需要，项目运行不依赖 Node
 *   # 另起终端，在仓库根目录用与 Dockerfile 相同的命令启动服务：
 *   python3 -m flask --app app.server run --host 127.0.0.1 --port 8000
 *   node harness.mjs               # 可用 QPACK_BASE_URL 覆盖服务地址
 *
 * 覆盖：
 *  0. 基线旧 app.js（取自 git HEAD）在“8 先点、1 后点、回包倒序”下确实被
 *     刷回 8（复现原 bug；取不到 git 基线时自动跳过）；
 *  1. 新 app.js 同样倒序回包：页面额度始终停在最新值 1，旧序号快照不渲染；
 *  2. 两拍之间调额：历史两拍额度严格 [8,1]，实发不超额度；
 *  3. 不等待回包的连点：调额8→推进、暂停→推进、恢复→推进，均按点击顺序生效；
 *  4. 重开时“旧回包迟到”：旧轮预算回包在重开成功后才送达，页面保持新轮；
 *  5. 重开时“旧请求迟到”（裸 HTTP）：旧轮请求 409，新轮状态不变；
 *  6. 推进回包挂起时显示“等候回包”，期间调额照常生效，释放后显示完成。
 */

import { JSDOM } from "jsdom";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ORIGIN = process.env.QPACK_BASE_URL || "http://127.0.0.1:8000";
const TEMPLATE = fs
  .readFileSync(path.join(ROOT, "app/templates/index.html"), "utf8")
  .replace(/<script src="\/static\/app\.js"><\/script>/, "");
const NEW_JS = fs.readFileSync(path.join(ROOT, "app/static/app.js"), "utf8");
// 场景 0 需要修复前的基线前端：优先从 git HEAD 取；取不到则跳过该场景。
let OLD_JS = null;
try {
  OLD_JS = execSync("git show HEAD:app/static/app.js", { cwd: ROOT, encoding: "utf8" });
} catch {
  OLD_JS = null;
}

let pass = 0;
let fail = 0;
function assert(name, cond, detail = "") {
  if (cond) {
    pass += 1;
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail += 1;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, { timeout = 9000, interval = 25, label = "" } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    let v;
    try {
      v = pred();
    } catch {
      v = undefined;
    }
    if (v) return v;
    await sleep(interval);
  }
  throw new Error(`waitFor 超时: ${label}`);
}

async function makePage(appJs) {
  const dom = new JSDOM(TEMPLATE, {
    url: `${ORIGIN}/`,
    pretendToBeVisual: true,
    runScripts: "dangerously",
  });
  const { window } = dom;
  const nodeFetch = globalThis.fetch;
  let handler = null;
  // jsdom 未实现 alert；旧版页面出错时会调用，桩掉以免干扰演练（新页面已不用 alert）。
  window.alert = () => {};
  // 页面内 fetch 走 Node 真实网络；handler 可对特定请求挂起回包以制造倒序/迟到。
  window.fetch = async (url, opts = {}) => {
    const abs = new URL(String(url), ORIGIN).href;
    if (handler) {
      const gated = await handler(abs, opts, nodeFetch);
      if (gated !== undefined) return gated;
    }
    return nodeFetch(abs, opts);
  };
  // 用真实 <script> 注入执行 app.js（与浏览器加载 /static/app.js 同一路径）。
  const script = window.document.createElement("script");
  script.textContent = appJs;
  window.document.body.appendChild(script);
  await waitFor(
    () => typeof window.document.getElementById("btn-init").onclick === "function",
    { label: "app.js 事件绑定完成", timeout: 5000 },
  );
  return {
    dom,
    window,
    doc: window.document,
    setHandler: (h) => {
      handler = h;
    },
  };
}

/** 拦截所有 POST /api/budget：真实请求立即发出（服务端按 seq 排序），
 *  但 Response 被挂起，由 harness 决定释放顺序。 */
function budgetHold(records) {
  return async (abs, opts, realFetch) => {
    if (abs.endsWith("/api/budget") && (opts.method || "GET") === "POST") {
      const rec = { resp: null, err: null, resolve: null, realP: null };
      rec.promise = new Promise((res) => {
        rec.resolve = res;
      });
      records.push(rec);
      rec.realP = realFetch(abs, opts).then(
        (r) => {
          rec.resp = r;
          return r;
        },
        (e) => {
          rec.err = e;
          throw e;
        },
      );
      return rec.promise;
    }
    return undefined;
  };
}
/** 通用挂起：拦截 URL 含 substr 的 POST，真实请求立即发出、响应挂起。 */
function pathHold(substr, records) {
  return async (abs, opts, realFetch) => {
    if (abs.includes(substr) && (opts.method || "GET") === "POST") {
      const rec = { resp: null, err: null, resolve: null, realP: null };
      rec.promise = new Promise((res) => {
        rec.resolve = res;
      });
      records.push(rec);
      rec.realP = realFetch(abs, opts).then(
        (r) => {
          rec.resp = r;
          return r;
        },
        (e) => {
          rec.err = e;
          throw e;
        },
      );
      return rec.promise;
    }
    return undefined;
  };
}

/** 释放挂起的回包：先等真实响应头到达，再把 Response 交给页面。 */
async function releaseRec(rec) {
  try {
    const r = await rec.realP;
    rec.resolve(r);
  } catch (e) {
    rec.resolve(Promise.reject(e));
  }
}

function ledgerRows(doc) {
  return [...doc.querySelectorAll(".ledger-row")].map((li) => ({
    cls: li.className,
    seq: li.querySelector(".lseq")?.textContent.trim(),
    kind: li.querySelector(".lkind")?.textContent.trim(),
    label: li.querySelector(".llabel")?.textContent.trim(),
    state: li.querySelector(".lstate")?.textContent.replace(/\s+/g, " ").trim(),
    sum: li.querySelector(".lsum")?.textContent.trim() || "",
  }));
}
function historyRows(doc) {
  return [...doc.querySelectorAll("#history-table tbody tr")].map((tr) => {
    const c = [...tr.children].map((td) => td.textContent.trim());
    return { tick: Number(c[0]), budget: parseInt(c[1], 10), sent: parseInt(c[2], 10), raw: c };
  });
}
async function clickInit(p, budget = "24", maxBlocked = "2") {
  p.doc.getElementById("max-blocked").value = maxBlocked;
  p.doc.getElementById("budget").value = budget;
  p.doc.getElementById("btn-init").click();
  await waitFor(
    () => /第 \d+ 轮/.test(p.doc.getElementById("round-pill").textContent)
      && !p.doc.querySelector(".ledger-row.is-error"),
    { label: "init adopted" },
  );
}

// ---------- 场景 0：基线旧前端复现原 bug ----------
async function scenario0BaselineBug() {
  console.log("\n=== 场景 0：基线 app.js 复现“8 先点、1 后点、先点回包晚到刷回 8” ===");
  const records = [];
  const p = await makePage(OLD_JS);
  p.doc.getElementById("max-blocked").value = "2";
  p.doc.getElementById("budget").value = "24";
  p.doc.getElementById("btn-init").click();
  await waitFor(() => p.doc.querySelector("#event-log li"), { label: "baseline init" });

  p.setHandler(budgetHold(records));
  p.doc.getElementById("budget-adjust").value = "8";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => records.length === 1, { label: "budget8 被挂起" });
  p.doc.getElementById("budget-adjust").value = "1";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => records.length === 2, { label: "budget1 被挂起" });

  await releaseRec(records[1]); // 后点的 1B 回包先到
  await waitFor(
    () => p.doc.getElementById("budget-adjust").placeholder === "1",
    { label: "基线先渲染 1" },
  );
  await releaseRec(records[0]); // 先点的 8B 回包晚到
  await sleep(400);
  const ph = p.doc.getElementById("budget-adjust").placeholder;
  assert("基线确实被晚到回包刷回 8（证明演练能抓到该 bug）", ph === "8", `placeholder=${ph}`);
  p.window.close();
}

// ---------- 场景 1：新前端倒序回包 ----------
async function scenario1FixedOutOfOrder() {
  console.log("\n=== 场景 1：新 app.js 同样倒序回包，额度不得退回 8 ===");
  const records = [];
  const p = await makePage(NEW_JS);
  await waitFor(() => p.doc.getElementById("btn-init"), { label: "page ready" });
  await clickInit(p, "24");
  const roundBefore = p.doc.getElementById("round-pill").textContent;

  p.setHandler(budgetHold(records));
  p.doc.getElementById("budget-adjust").value = "8";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => records.length === 1, { label: "budget8 held" });
  await waitFor(() => ledgerRows(p.doc).some((r) => r.seq === "#1" && /等候回包/.test(r.state)));
  p.doc.getElementById("budget-adjust").value = "1";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => records.length === 2, { label: "budget1 held" });
  await waitFor(() => ledgerRows(p.doc).some((r) => r.seq === "#2" && /等候回包/.test(r.state)));

  await releaseRec(records[1]); // seq2(=1B) 先落地
  await waitFor(
    () => p.doc.getElementById("budget-pill").textContent.includes("1 字节/拍"),
    { label: "额度条显示 1B" },
  );
  assert("后到的 #2 渲染后额度条=1B",
    p.doc.getElementById("budget-pill").textContent.replace(/\s+/g, " ").includes("当前已知额度：1 字节/拍"),
    p.doc.getElementById("budget-pill").textContent);
  assert("序号条推进到 #2", p.doc.getElementById("seq-pill").textContent.includes("#2"),
    p.doc.getElementById("seq-pill").textContent);

  await releaseRec(records[0]); // seq1(=8B) 晚到
  await sleep(500);
  const pill = p.doc.getElementById("budget-pill").textContent.replace(/\s+/g, " ");
  assert("【核心修复】#1 的 8B 晚到后额度仍是 1B",
    pill.includes("当前已知额度：1 字节/拍") && !pill.includes("8 字节"), pill);
  assert("轮次未变", p.doc.getElementById("round-pill").textContent === roundBefore);

  const rows = ledgerRows(p.doc);
  const r1 = rows.find((r) => r.seq === "#1");
  const r2 = rows.find((r) => r.seq === "#2");
  assert("台账 #1 已完成并标注“回包落后未覆盖”",
    r1 && /已完成/.test(r1.state) && /落后/.test(r1.sum), JSON.stringify(r1));
  assert("台账 #2 已完成", r2 && /已完成/.test(r2.state), JSON.stringify(r2));
  assert("额度输入框仍显示用户最后输入 1", p.doc.getElementById("budget-adjust").value === "1");
  assert("没有错误 toast", p.doc.querySelectorAll("#toast-host .toast").length === 0);
  p.window.close();
}

// ---------- 场景 2：两拍之间调额 ----------
async function scenario2BudgetBetweenTicks() {
  console.log("\n=== 场景 2：两拍之间调额，前拍 8B、后拍 1B ===");
  const p = await makePage(NEW_JS);
  await waitFor(() => p.doc.getElementById("btn-init"), { label: "page ready" });
  await clickInit(p, "8");

  p.doc.getElementById("req-path").value = "/two-tick";
  p.doc.getElementById("req-headers").value = `x-race-long: ${"b".repeat(48)}`;
  p.doc.getElementById("btn-add-request").click();
  await waitFor(() => {
    const rows = ledgerRows(p.doc);
    const last = rows[rows.length - 1];
    return last && /已完成/.test(last.state) && last.label.includes("/two-tick");
  }, { label: "request added" });

  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 0 拍"),
    { label: "tick0 done" });
  let hist = historyRows(p.doc);
  assert("拍0 记录额度=8B 且实发≤8", hist[0]?.budget === 8 && hist[0].sent <= 8,
    JSON.stringify(hist[0]));

  p.doc.getElementById("budget-adjust").value = "1";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => p.doc.getElementById("budget-pill").textContent.includes("1 字节/拍"),
    { label: "budget 1 applied" });

  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 1 拍"),
    { label: "tick1 done" });
  hist = historyRows(p.doc);
  assert("两拍额度顺序严格 [8,1]", hist.slice(0, 2).map((h) => h.budget).join(",") === "8,1",
    JSON.stringify(hist.map((h) => ({ t: h.tick, b: h.budget, s: h.sent }))));
  assert("拍1 实发≤1B（新额度生效）", hist[1].sent <= 1, `sent=${hist[1]?.sent}`);
  assert("拍状态条显示最近一拍完成摘要",
    /第 1 拍完成：额度 1B/.test(p.doc.getElementById("tick-status").textContent),
    p.doc.getElementById("tick-status").textContent);
  p.window.close();
}

// ---------- 场景 3：不等回包的连点顺序 ----------
async function scenario3RapidClickOrder() {
  console.log("\n=== 场景 3：连点不等待回包：调额→推进、暂停→推进、恢复→推进 ===");
  const p = await makePage(NEW_JS);
  await waitFor(() => p.doc.getElementById("btn-init"), { label: "page ready" });
  await clickInit(p, "24");

  // 调额 8 与推进在同一个同步执行段里连续点击（两个请求几乎同时在途）
  p.doc.getElementById("budget-adjust").value = "8";
  p.doc.getElementById("btn-budget").click();
  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 0 拍"),
    { label: "rapid budget+tick done" });
  let hist = historyRows(p.doc);
  assert("连点 调额8→推进：第 0 拍按点击顺序使用 8B", hist[0]?.budget === 8,
    JSON.stringify(hist[0]));
  assert("推进按钮在途计数已归零", !/在途/.test(p.doc.getElementById("btn-tick").textContent),
    p.doc.getElementById("btn-tick").textContent);

  // 暂停与推进连点
  p.doc.getElementById("btn-pause").click();
  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 1 拍"),
    { label: "pause+tick done" });
  hist = historyRows(p.doc);
  assert("连点 暂停→推进：第 1 拍记录为暂停态",
    hist[1] && /暂停/.test(hist[1].raw[6]), hist[1]?.raw[6]);
  assert("编码器状态 pill 显示已暂停",
    p.doc.getElementById("encoder-status").textContent.includes("已暂停"),
    p.doc.getElementById("encoder-status").textContent);
  const pauseRows = ledgerRows(p.doc).filter((r) => r.kind === "暂停" || r.kind === "推进");
  assert("台账中暂停/推进均完成且序号递增",
    pauseRows.every((r) => /已完成/.test(r.state)) && pauseRows.length >= 3,
    JSON.stringify(pauseRows.map((r) => [r.seq, r.kind, r.state])));

  // 恢复后再推进
  p.doc.getElementById("btn-resume").click();
  await waitFor(() => p.doc.getElementById("encoder-status").textContent.includes("运行中"),
    { label: "resume reflected" });
  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 2 拍"),
    { label: "resume+tick done" });
  hist = historyRows(p.doc);
  assert("恢复后第 2 拍记录为运行态", hist[2] && /运行/.test(hist[2].raw[6]) && !/暂停/.test(hist[2].raw[6]),
    hist[2]?.raw[6]);
  p.window.close();
}

// ---------- 场景 4：重开时旧回包迟到 ----------
async function scenario4ReopenLateResponse() {
  console.log("\n=== 场景 4：重开成功后旧轮预算回包才到（旧回包迟到）===");
  const records = [];
  const p = await makePage(NEW_JS);
  await waitFor(() => p.doc.getElementById("btn-init"), { label: "page ready" });
  await clickInit(p, "8");

  p.doc.getElementById("btn-tick").click();
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 0 拍"),
    { label: "old round tick" });
  assert("旧轮已有 1 拍历史（额度 8）", historyRows(p.doc)[0]?.budget === 8);
  const oldRoundText = p.doc.getElementById("round-pill").textContent;

  // 旧轮调额请求发出但回包被挂起
  p.setHandler(budgetHold(records));
  p.doc.getElementById("budget-adjust").value = "7";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => records.length === 1, { label: "old budget held" });
  await waitFor(() => ledgerRows(p.doc).some((r) => r.label.includes("7 字节") && /等候回包/.test(r.state)));

  // 不等旧回包，直接重开（新开场额度 1）
  p.setHandler(null);
  p.doc.getElementById("budget").value = "1";
  p.doc.getElementById("btn-init").click();
  await waitFor(() => p.doc.getElementById("budget-pill").textContent.includes("1 字节/拍"),
    { label: "new round budget 1" });
  const newRoundText = p.doc.getElementById("round-pill").textContent;
  assert("重开后轮次号变大", newRoundText !== oldRoundText, `${oldRoundText} => ${newRoundText}`);
  assert("重开后额度条=新轮 1B",
    p.doc.getElementById("budget-pill").textContent.replace(/\s+/g, " ").includes("当前已知额度：1 字节/拍"));

  const oldRow = ledgerRows(p.doc).find((r) => r.label.includes("7 字节"));
  assert("旧轮在途动作被台账标记“旧轮作废”", oldRow && /旧轮作废/.test(oldRow.state),
    JSON.stringify(oldRow));
  assert("新轮历史区为空（未显示旧轮拍记录）",
    p.doc.querySelector("#history-table tbody").textContent.includes("尚未推进任何拍"),
    p.doc.querySelector("#history-table tbody").textContent.slice(0, 60));

  // 旧回包此刻才送达页面
  await releaseRec(records[0]);
  await sleep(600);
  assert("旧回包迟到后，轮次仍停在新轮",
    p.doc.getElementById("round-pill").textContent === newRoundText,
    p.doc.getElementById("round-pill").textContent);
  const pill = p.doc.getElementById("budget-pill").textContent.replace(/\s+/g, " ");
  assert("旧回包迟到后额度仍为 1B（未被旧轮 7/8 刷回）",
    pill.includes("当前已知额度：1 字节/拍") && !pill.includes("7 字节"), pill);
  assert("旧轮拍记录没有被刷回历史表",
    p.doc.querySelector("#history-table tbody").textContent.includes("尚未推进任何拍"));
  const afterRow = ledgerRows(p.doc).find((r) => r.label.includes("7 字节"));
  assert("旧动作台账终态为旧轮作废且有说明",
    afterRow && /旧轮作废/.test(afterRow.state) && /旧轮/.test(afterRow.sum), JSON.stringify(afterRow));
  p.window.close();
}

// ---------- 场景 5：重开时旧请求迟到（裸 HTTP） ----------
async function scenario5LateOldRequestHTTP() {
  console.log("\n=== 场景 5：重开后旧轮请求才到服务端（旧请求迟到）===");
  const nodeFetch = globalThis.fetch;
  const post = (path, body) =>
    nodeFetch(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }));

  const oldS = await post("/api/session", { max_blocked: 2, budget: 8 });
  const newS = await post("/api/session", { max_blocked: 2, budget: 1 });
  const stale = await post("/api/budget", {
    budget: 99, round: oldS.json.round_id, cid: "jsdom-harness", seq: 1,
  });
  assert("旧轮迟到调额 HTTP 409 + stale_round",
    stale.status === 409 && stale.json.stale_round === true, `status=${stale.status}`);
  const cur = await nodeFetch(`${ORIGIN}/api/state`).then((r) => r.json());
  assert("新轮额度仍为 1B、轮次为新轮",
    cur.budget === 1 && cur.round_id === newS.json.round_id && cur.tick === 0,
    `budget=${cur.budget} round=${cur.round_id}`);
}

async function main() {
  // 先确认服务在线
  try {
    const r = await globalThis.fetch(`${ORIGIN}/api/state`);
    console.log(`服务在线：${ORIGIN}（/api/state HTTP ${r.status}）`);
  } catch (e) {
    console.error(`无法连接 ${ORIGIN}，请先启动 Flask 服务：${e.message}`);
    process.exit(2);
  }
  if (OLD_JS) {
    await scenario0BaselineBug();
  } else {
    console.log("\n=== 场景 0 跳过：取不到 git HEAD 中的基线 app.js ===");
  }
  await scenario1FixedOutOfOrder();
  await scenario2BudgetBetweenTicks();
  await scenario3RapidClickOrder();
  await scenario4ReopenLateResponse();
  await scenario5LateOldRequestHTTP();
  await scenario6TickWaitingDisplay();
  console.log(`\n${"=".repeat(64)}\n页面演练结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

// ---------- 场景 6：拍的“等候回包 / 已完成”可见，且不阻塞其它按钮 ----------
async function scenario6TickWaitingDisplay() {
  console.log("\n=== 场景 6：推进回包挂起时显示“等候”，期间调额照常生效，释放后显示完成 ===");
  const records = [];
  const p = await makePage(NEW_JS);
  await waitFor(() => p.doc.getElementById("btn-init"), { label: "page ready" });
  await clickInit(p, "24");

  p.setHandler(pathHold("/api/tick", records));
  p.doc.getElementById("btn-tick").click(); // seq1：拍0（服务端按当时额度 24 执行）

  await waitFor(() => {
    const st = p.doc.getElementById("tick-status");
    return st.classList.contains("pending") && st.textContent.includes("等候回包");
  }, { label: "tick 等候状态" });
  assert("拍状态条显示“等候回包”（pending 样式）",
    p.doc.getElementById("tick-status").textContent.includes("等候回包"),
    p.doc.getElementById("tick-status").textContent);
  assert("推进按钮显示在途计数且未被禁用（调额等仍可点）",
    /1 拍在途/.test(p.doc.getElementById("btn-tick").textContent)
      && p.doc.getElementById("btn-tick").disabled === false,
    p.doc.getElementById("btn-tick").textContent);
  const tickRow = ledgerRows(p.doc).find((r) => r.kind === "推进");
  assert("台账中该拍为“等候回包”", tickRow && /等候回包/.test(tickRow.state), JSON.stringify(tickRow));

  // 拍回包未到期间，调额（seq2）立即完成并更新权威额度条
  p.setHandler(null); // 调额请求不再挂起
  p.doc.getElementById("budget-adjust").value = "5";
  p.doc.getElementById("btn-budget").click();
  await waitFor(() => p.doc.getElementById("budget-pill").textContent.includes("5 字节/拍"),
    { label: "waiting 期间调额生效" });
  assert("拍在途时调额仍生效，额度条=5B",
    p.doc.getElementById("budget-pill").textContent.includes("当前已知额度：5 字节/拍"));

  // 释放拍回包
  p.setHandler(pathHold("/api/tick", records)); // 保持 handler 存在即可（记录已有 1 条）
  await releaseRec(records[0]);
  await waitFor(() => p.doc.getElementById("tick-status").textContent.includes("已完成：第 0 拍"),
    { label: "tick 完成状态" });
  assert("拍状态条转为“已完成：第 0 拍…”",
    /已完成：第 0 拍完成：额度 24B/.test(p.doc.getElementById("tick-status").textContent),
    p.doc.getElementById("tick-status").textContent);
  assert("推进按钮在途计数清除",
    p.doc.getElementById("btn-tick").textContent.trim() === "推进一拍 ▶",
    p.doc.getElementById("btn-tick").textContent);
  const hist = historyRows(p.doc);
  assert("历史只有拍0一行且额度为拍执行时的 24B（调额在该拍点击之后）",
    hist.length === 1 && hist[0].budget === 24, JSON.stringify(hist.map((h) => h.budget)));
  assert("额度条保持调额后的 5B（旧拍快照序号落后未覆盖）",
    p.doc.getElementById("budget-pill").textContent.includes("当前已知额度：5 字节/拍"));
  p.window.close();
}

main().catch((e) => {
  console.error("harness 异常:", e);
  process.exit(2);
});
