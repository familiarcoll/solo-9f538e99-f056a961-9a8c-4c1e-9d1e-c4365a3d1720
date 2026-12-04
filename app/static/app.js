/* QPACK 阻塞模拟台前端逻辑（原生 JS，无依赖）。
 *
 * 并发模型（修复“先点的调额回包晚到，把页面刷回 8 字节”一类倒序覆盖）：
 * 1. 每次初始化 / 载入样例由服务端开启新“轮次”（round_no 单调、round_id 唯一）；
 * 2. 本页每一次调额 / 加请求 / 暂停 / 恢复 / 推进都按点击顺序分配 seq，
 *    随请求带上 cid/round/seq，服务端按序号放行；
 * 3. 回包到达后，只有“轮次更新或同轮 last_seq 不落后”的全量状态才允许渲染，
 *    倒序晚到的旧快照直接丢弃；旧轮的在途回包同样丢弃；
 * 4. 每个点击在“本轮动作清单”里留下 等候回包 / 已完成 / 旧轮作废 / 失败 状态，
 *    调额回包未到时推进按钮仍可点击，拍状态实时可见。
 */

const $ = (id) => document.getElementById(id);

const KIND_LABEL = {
  tick: "推进",
  budget: "调额",
  request: "加请求",
  pause: "暂停",
  resume: "恢复",
  "open-init": "初始化",
  "open-sample": "载样例",
};

// 本页面实例标识：服务端序号闸门按 (round, cid) 隔离，多标签页互不卡死。
const cid = (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
  ? globalThis.crypto.randomUUID()
  : `page-${Date.now()}-${Math.random().toString(16).slice(2)}`;

let state = null;
let roundNo = 0;          // 已渲染快照的服务端轮次号
let currentRound = null;   // 当前轮次 round_id
let viewSeq = 0;           // 已渲染快照的 last_seq
let actionSeq = 0;        // 本页本轮已分配的点击序号
let uidSeq = 0;
/** @type {Array<object>} 本轮（含已作废旧轮）动作台账，按点击顺序 */
let actions = [];
let ledgerStickBottom = true;

async function call(url, body) {
  const opts = body === undefined
    ? { method: "GET" }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const resp = await fetch(url, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function escapeHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(message, kind = "error", ms = 4600) {
  const host = $("toast-host");
  if (!host) return;
  const el = document.createElement("div");
  el.className = `toast${kind === "info" ? " info" : ""}`;
  el.textContent = message;
  host.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity .3s ease";
    window.setTimeout(() => el.remove(), 320);
  }, ms);
}

// ---- 状态渲染 ----

function renderAll() {
  renderStreams();
  renderPending();
  renderHistory();
  renderEvents();
  renderEncoderStatus();
  renderRoundBar();
}

function renderEncoderStatus() {
  const el = $("encoder-status");
  if (!state) {
    el.textContent = "编码器流：未初始化";
    el.className = "status-pill";
    return;
  }
  if (state.encoder_paused) {
    el.textContent = "编码器流：已暂停（指令排队中，不发送）";
    el.className = "status-pill paused";
  } else {
    el.textContent = "编码器流：运行中";
    el.className = "status-pill running";
  }
  const adj = $("budget-adjust");
  if (adj && document.activeElement !== adj) adj.placeholder = String(state.budget);
}

function renderRoundBar() {
  const roundPill = $("round-pill");
  const budgetPill = $("budget-pill");
  const seqPill = $("seq-pill");
  if (!state) {
    roundPill.textContent = "本轮：未开始（请先初始化或载入样例）";
    budgetPill.textContent = "当前已知额度：—";
    seqPill.textContent = "已应用点击序号：—";
    return;
  }
  roundPill.textContent = `本轮：第 ${state.round_no ?? "?"} 轮 · ${state.round_id ?? "?"}`;
  budgetPill.textContent = `当前已知额度：${state.budget} 字节/拍`;
  seqPill.textContent = `已应用点击序号：#${state.last_seq ?? 0} · 已推进 ${state.tick} 拍`;
}

function badge(st) {
  const map = {
    queued: ["queued", "排队中"],
    waiting: ["waiting", "等待表项"],
    delivered: ["delivered", "已交付"],
    error: ["error", "解码错误"],
  };
  const [cls, text] = map[st] || ["queued", st];
  return `<span class="badge ${cls}">${text}</span>`;
}

function renderStreams() {
  const tb = $("streams-table").querySelector("tbody");
  if (!state || !state.streams.length) {
    tb.innerHTML = `<tr><td colspan="9" style="color:var(--muted)">尚无请求流</td></tr>`;
    return;
  }
  tb.innerHTML = state.streams.map((s) => `
    <tr>
      <td class="mono">${s.stream_id}</td>
      <td class="mono">${escapeHtml(s.path)}</td>
      <td>${badge(s.state)}</td>
      <td>${s.created_tick}</td>
      <td>${s.delivered_tick ?? "—"}</td>
      <td class="mono">${s.header_block_len}B<div class="hex small">${s.header_block_hex}</div></td>
      <td class="mono">${s.encoder_bytes_hex ? s.encoder_bytes_hex.length / 2 + "B" : "无"}
        ${s.encoder_bytes_hex ? `<div class="hex small">${s.encoder_bytes_hex}</div>` : ""}</td>
      <td class="mono">${s.bytes_sent}/${s.header_block_len}B</td>
      <td class="small mono">${s.decoded_headers
        ? s.decoded_headers.map(([n, v]) => `${escapeHtml(n)}:${escapeHtml(v)}`).join("<br>")
        : "—"}</td>
    </tr>`).join("");
}

function labelOf(sid) {
  sid = Number(sid);
  if (sid === 6) return "encoder";
  if (sid === 10) return "decoder";
  return `request/${sid}`;
}

function renderPending() {
  const box = $("pending-view");
  if (!state) { box.innerHTML = ""; return; }
  const entries = Object.entries(state.pending || {});
  if (!entries.length) {
    box.innerHTML = `<span style="color:var(--muted)">所有队列已清空</span>`;
    return;
  }
  box.innerHTML = entries.map(([sid, chunks]) => {
    const pausedTag = labelOf(sid) === "encoder" && state.encoder_paused
      ? ` <span class="badge waiting">已暂停</span>` : "";
    return `<div class="stream-box">
      <h3>流 ${escapeHtml(labelOf(sid))} (id=${sid})${pausedTag}</h3>
      ${chunks.map((c) => `<span class="chip"><span class="kind">${escapeHtml(c.kind)}</span>
        ${c.len}B · ${escapeHtml(c.label)}${c.ref_stream !== null ? ` · ref流${c.ref_stream}` : ""}
        <span class="hex">${c.hex_preview}…</span></span>`).join("")}
    </div>`;
  }).join("");
}

function renderHistory() {
  const tb = $("history-table").querySelector("tbody");
  if (!state) {
    tb.innerHTML = `<tr><td colspan="7" style="color:var(--muted)">尚未初始化会话</td></tr>`;
    return;
  }
  tb.innerHTML = (state.history || []).map((h) => {
    const per = Object.entries(h.per_stream || {})
      .map(([k, v]) => `${k}:${v}B`).join("，") || "—";
    return `<tr>
      <td>${h.tick}</td>
      <td>${h.budget}B</td>
      <td class="mono"><strong>${h.bytes_sent}</strong>B</td>
      <td class="mono small">${per}</td>
      <td class="mono">${h.delivered.length ? h.delivered.join(", ") : "—"}</td>
      <td class="mono">${h.blocked_now.length ? h.blocked_now.join(", ") : "—"}</td>
      <td>${h.encoder_paused ? '<span class="badge waiting">暂停</span>' : '<span class="badge delivered">运行</span>'}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="7" style="color:var(--muted)">尚未推进任何拍</td></tr>`;
}

function renderEvents() {
  const ol = $("event-log");
  if (!state) { ol.innerHTML = ""; return; }
  ol.innerHTML = (state.event_log || []).slice().reverse().map((e) =>
    `<li><span class="kind-${e.kind}">[${e.kind}]</span> 拍${e.tick} — ${escapeHtml(e.message)}</li>`
  ).join("");
}

// ---- 动作台账（点击顺序 + 回包状态）----

function addLedgerEntry(entry) {
  actions.push(entry);
  renderLedger();
  return entry;
}

function statusText(a) {
  switch (a.status) {
    case "pending": return `<span class="spinner"></span>等候回包`;
    case "done": return "✓ 已完成";
    case "stale": return "⊘ 旧轮作废";
    case "error": return "✗ 失败";
    default: return a.status;
  }
}

function renderLedger() {
  const ol = $("action-ledger");
  const btnTick = $("btn-tick");
  if (!actions.length) {
    ol.innerHTML = `<li class="ledger-empty">还没有动作：初始化后，这里按点击顺序列出调额、加请求、暂停、恢复、推进及其回包状态</li>`;
  } else {
    ol.innerHTML = actions.map((a) => {
      const seqLabel = a.seq ? `#${a.seq}` : "开轮";
      const detail = a.status === "error"
        ? (a.error || "请求失败")
        : [a.summary, a.note].filter(Boolean).join("；");
      return `<li class="ledger-row is-${a.status}">
        <span class="lseq">${seqLabel}</span>
        <span class="lkind">${KIND_LABEL[a.kind] || a.kind}</span>
        <span class="llabel">${escapeHtml(a.label)}</span>
        <span class="lstate ${a.status}">${statusText(a)}</span>
        ${detail ? `<span class="lsum">${escapeHtml(detail)}</span>` : ""}
      </li>`;
    }).join("");
    if (ledgerStickBottom) ol.scrollTop = ol.scrollHeight;
  }
  const pendingTicks = actions.filter((a) => a.kind === "tick" && a.status === "pending").length;
  if (btnTick) {
    btnTick.textContent = pendingTicks
      ? `推进一拍 ▶（${pendingTicks} 拍在途）`
      : "推进一拍 ▶";
  }
  renderTickStatus();
}

function renderTickStatus() {
  const el = $("tick-status");
  if (!el) return;
  const ticks = actions.filter((a) => a.kind === "tick");
  if (!ticks.length) {
    el.className = "tick-status";
    el.textContent = state
      ? `当前待推进：第 ${state.tick} 拍（历史已有 ${(state.history || []).length} 拍）`
      : "尚未推进任何拍";
    return;
  }
  const a = ticks[ticks.length - 1];
  el.className = `tick-status ${a.status === "pending" ? "pending"
    : a.status === "error" ? "error"
    : a.status === "done" ? "done" : ""}`;
  if (a.status === "pending") {
    el.textContent = `▶ 推进 #${a.seq}：请求已发出，正在等候回包…（回包未到也可以继续调额 / 暂停 / 加请求）`;
  } else if (a.status === "done") {
    el.textContent = `✓ 推进 #${a.seq} 已完成：${a.summary || ""}`;
  } else if (a.status === "error") {
    el.textContent = `✗ 推进 #${a.seq} 失败：${a.error || ""}`;
  } else {
    el.textContent = `⊘ 推进 #${a.seq} 属于重开前的旧轮，已作废`;
  }
}

// ---- 快照版本闸门：倒序 / 旧轮回包不得覆盖当前画面 ----

function adoptSnapshot(s) {
  if (!s || typeof s !== "object") return false;
  const rno = Number(s.round_no) || 0;
  const lseq = Number(s.last_seq) || 0;
  // 更旧轮次的全量快照（重开前发出、重开后才到的回包）。
  if (roundNo !== 0 && rno < roundNo) return false;
  // 同轮内序号落后的快照（先点的请求晚到、后点的先回）。
  if (rno === roundNo && lseq < viewSeq) return false;

  const newRound = rno > roundNo;
  if (newRound) {
    // 重开成功：把仍在途的旧轮动作标记作废（开轮动作自身由调用方收尾）。
    for (const a of actions) {
      if (a.status === "pending" && a.kind !== "open-init" && a.kind !== "open-sample") {
        a.status = "stale";
        a.note = "重开成功：旧轮在途操作作废";
      }
    }
    roundNo = rno;
    currentRound = s.round_id;
    actionSeq = 0;
    viewSeq = 0;
  }
  if (lseq > viewSeq) viewSeq = lseq;
  state = s;
  renderAll();
  renderLedger();
  return true;
}

function summarize(kind, data, s) {
  if (kind === "tick") {
    const h = data.tick_record || {};
    const delivered = h.delivered && h.delivered.length ? `，本拍交付流 ${h.delivered.join(",")}` : "";
    return `第 ${h.tick} 拍完成：额度 ${h.budget}B，实发 ${h.bytes_sent}B${delivered}`;
  }
  if (kind === "budget") return `当前已知每拍额度 = ${s.budget} 字节`;
  if (kind === "pause") return "编码器指令流已暂停（指令继续排队、不发送）";
  if (kind === "resume") return "编码器指令流已恢复";
  if (kind === "request") {
    const req = (s.streams || []).find((x) => x.stream_id === data.stream_id);
    return `已加入流 ${data.stream_id}${req ? `（${req.path}）` : ""}，头块 ${req ? req.header_block_len : "?"}B`;
  }
  return "";
}

// ---- 动作派发：同步取参、立即占序号、回包按版本闸门落地 ----

function sendAction(kind, label, url, bodyExtra) {
  if (!currentRound) {
    toast("会话尚未初始化，请先在第 1 节点击“初始化会话”或“载入阻塞复现样例”");
    return;
  }
  const seq = ++actionSeq;
  const entry = {
    uid: ++uidSeq, kind, seq, label,
    status: "pending", summary: "", note: "", error: "",
    round: currentRound,
  };
  addLedgerEntry(entry);

  const body = Object.assign({ cid, round: currentRound, seq }, bodyExtra || {});
  call(url, body).then((data) => {
    const snap = kind === "tick" || kind === "request" ? data.state : data;
    const accepted = adoptSnapshot(snap);
    if (entry.round !== currentRound) {
      entry.status = "stale";
      entry.note = "回包属于重开前的旧轮，已丢弃，页面保持当前轮";
    } else {
      entry.status = "done";
      entry.summary = summarize(kind, data, snap);
      if (!accepted) entry.note = "回包到达顺序落后，画面已按更新的序号渲染";
    }
    renderLedger();
  }).catch((err) => {
    if (err.data && err.data.stale_round) {
      entry.status = "stale";
      entry.note = "服务端确认该旧轮操作已作废";
      if (err.data.state) adoptSnapshot(err.data.state);
    } else if (entry.round !== currentRound) {
      entry.status = "stale";
      entry.note = "重开后该操作的结果已不属于当前轮";
    } else {
      entry.status = "error";
      entry.error = err.message;
      toast(`${label}失败：${err.message}`);
    }
    renderLedger();
  });
}

function openRound(kind, url, payload, label) {
  const entry = addLedgerEntry({
    uid: ++uidSeq, kind, seq: null, label,
    status: "pending", summary: "", note: "", error: "", round: null,
  });
  call(url, payload).then((s) => {
    const accepted = adoptSnapshot(s);
    entry.status = accepted ? "done" : "stale";
    entry.summary = accepted
      ? `已开启第 ${s.round_no} 轮（${s.round_id}）：max_blocked=${s.max_blocked}，额度 ${s.budget}B`
      : "开轮回包晚于更新的重开，未采用";
    renderLedger();
  }).catch((err) => {
    entry.status = "error";
    entry.error = err.message;
    entry.summary = err.message;
    renderLedger();
    toast(`${label}失败：${err.message}`);
  });
}

// ---- 事件绑定（参数在点击当刻同步读取，避免读到后续输入值）----

$("btn-init").onclick = () => {
  openRound("open-init", "/api/session", {
    max_blocked: Number($("max-blocked").value),
    budget: Number($("budget").value),
  }, `初始化会话（max_blocked=${$("max-blocked").value}，budget=${$("budget").value}B）`);
};

$("btn-sample").onclick = () => {
  openRound("open-sample", "/api/sample/blocking", {
    max_blocked: Number($("max-blocked").value),
    budget: Number($("budget").value),
  }, `载入阻塞复现样例（max_blocked=${$("max-blocked").value}，budget=${$("budget").value}B）`);
};

$("btn-tick").onclick = () => {
  const nextTick = state ? state.tick : 0;
  sendAction("tick", `推进一拍（即将执行第 ${nextTick} 拍）`, "/api/tick", {});
};

$("btn-pause").onclick = () => {
  sendAction("pause", "暂停编码器指令流", "/api/encoder/pause", {});
};

$("btn-resume").onclick = () => {
  sendAction("resume", "恢复编码器指令流", "/api/encoder/resume", {});
};

$("btn-budget").onclick = () => {
  const raw = $("budget-adjust").value.trim();
  const v = Number(raw);
  if (raw === "" || !Number.isInteger(v) || v <= 0) {
    toast("每拍额度必须是正整数（字节）");
    $("budget-adjust").focus();
    return;
  }
  sendAction("budget", `把每拍额度调整为 ${v} 字节`, "/api/budget", { budget: v });
};

$("budget-adjust").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("btn-budget").click();
  }
});

$("btn-add-request").onclick = () => {
  const path = $("req-path").value;
  sendAction("request", `加入请求 ${path}`, "/api/request", {
    path,
    method: $("req-method").value,
    headers: $("req-headers").value,
  });
};

$("btn-decode").onclick = async () => {
  try {
    const url = `/api/decode?kind=${$("decode-kind").value}&hex=${encodeURIComponent($("decode-hex").value)}`;
    const r = await call(url);
    $("decode-out").textContent = JSON.stringify(r, null, 2);
  } catch (e) {
    $("decode-out").textContent = e.message;
  }
};

// 台账滚动位置跟踪：用户上翻查看时不强制滚到底。
$("action-ledger").addEventListener("scroll", (e) => {
  const el = e.currentTarget;
  ledgerStickBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 32;
});

// ---- 启动：若服务端已有会话（如容器重启前……内存态通常没有），直接同步当前轮 ----
(async function boot() {
  try {
    const s = await call("/api/state");
    adoptSnapshot(s);
  } catch (_e) {
    renderRoundBar();
  }
})();
