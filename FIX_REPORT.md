# QPACK 演练页并发修复报告

日期：2026-12-04
范围：`app/server.py`、`app/engine.py`、`app/static/app.js`、
`app/templates/index.html`、`app/static/style.css`，新增
`tests/test_server.py`、`examples/verify_round_race.py`、
`tests/e2e_jsdom/harness.mjs`。

## 1. 问题现象与根因

复现路径（原页面）：

1. 在第 2 节把“调整每拍额度”填成 **8**，点“应用额度”（请求 A）；
2. 立刻把输入改成 **1**，再点“应用额度”（请求 B）；
3. 若 A 的回包晚于 B 到达（网络/服务线程调度/浏览器连接复用都可能造成），
   页面被 A 的全量状态回包 `refresh()` 覆盖，额度显示/历史又回到 **8**。

同类缺陷同时影响推进、暂停、恢复、加请求：每个按钮的处理函数都是
“发请求 → 拿到回包 → 无条件 `refresh(回包里的全量 state)`”，没有任何
顺序/轮次保护。于是：

- 回包倒序时，旧快照覆盖新快照（额度、队列、拍记录都会“回退”）；
- 初始化/载入样例是整会话替换，但在途的旧轮动作回包回来后仍会 `refresh`
  旧会话数据，把刚重开的页面冲掉；
- 按钮没有在途/等候反馈，快速连点时用户无法知道某一拍是已发出在等回包
  还是已经完成；
- 服务端五个写接口各自在全局锁内改状态，但锁的获取顺序不保证等于页面
  点击顺序：先点的调额请求可能后于后点的推进被执行，导致
  “两拍之间调额”时拍记录用错额度。

## 2. 修复内容

### 2.1 前端 `app/static/app.js`（重写交互层，渲染函数保留）

- **轮次 + 点击序号**：每次“初始化/载入样例”采用服务端签发的
  `round_no/round_id`；页面实例生成 `cid`；本页本轮的调额/加请求/暂停/
  恢复/推进按点击顺序分配 `seq`（从 1 递增），参数在点击当刻同步读取
  （避免读到用户后来输入的值），随请求发送 `{cid, round, seq, ...}`。
- **快照版本闸门 `adoptSnapshot()`**：全量状态只有满足
  `round_no 更新` 或 `同轮 last_seq 不落后于已渲染序号` 才允许渲染；
  倒序晚到的旧序号快照、重开前旧轮快照一律丢弃。权威额度/轮次/序号
  显示在新增的“本轮状态条”上，不再依赖任何单次回包直接写界面。
- **本轮动作台账**：每次点击生成一行，按点击顺序列出 `#序号 / 类型 /
  说明 / 状态`，状态实时为 `等候回包（spinner）→ 已完成（带结果摘要）`，
  异常为 `失败`，旧轮动作/回包为 `⊘ 旧轮作废` 并附原因。
- **拍状态条 + 按钮在途计数**：`#tick-status` 明确显示最近一次推进是
  “请求已发出，正在等候回包…”还是“✓ 第 N 拍完成：额度 XB，实发 YB”；
  推进按钮显示 `（N 拍在途）`，但**从不因其它动作在途而禁用**——调额
  回包未到时推进照常可点。
- 错误提示由阻塞式 `alert()` 改为右下角非阻塞 toast；页面加载时
  `GET /api/state` 自动同步已有会话（无会话则保持引导状态）；额度输入框
  支持回车应用。

### 2.2 后端 `app/server.py` + `app/engine.py`

- `SimState` 新增 `round_no`（进程内单调）、`round_id`（`rN-uuid`）、
  `last_seq`，并进入 `/api/state` 等所有序列化结果。
- `/api/session` 与 `/api/sample/blocking` 每次都签发新轮次
  （`_mint_round`）。
- 新增 `ActionGuard`：对带 `round+seq` 的五类动作，用条件变量按
  `(round_id, cid)` 的序号放行（`_SEQ_GATES`），保证**服务端生效顺序 =
  同一页的点击顺序**；进入时持有全局 `_LOCK` 并在锁内复核轮次，
  “轮次复核 + 改状态 + 序列化”原子完成；`__exit__` 释放序号闸门与锁，
  异常路径也不会卡死后续序号（序号缺口 5 秒兜底放行）。
- 轮次不匹配的迟到请求返回 **409 `{"stale_round": true, ...}`**，
  完全不触碰新 `STATE`（重开后才到的旧请求作废）；旧轮 409 回包若携带
  当前状态，前端仍会用版本闸门 reconcile。
- 不带 `round/seq` 的旧调用方式（脚本、README 里的直接 API、既有自测）
  行为完全不变。

### 2.3 页面 `index.html` / `style.css`

- 第 2 节新增：轮次/当前已知额度/已应用序号状态条（`#round-pill`、
  `#budget-pill`、`#seq-pill`）、拍状态行（`#tick-status`）、
  本轮点击顺序台账（`#action-ledger`）、全局 toast 容器。原有元素 ID
  与表格列全部保留。
- 新增台账行、状态徽标、spinner、toast 的样式（暗色主题一致）。

### 2.4 测试与核对脚本

- `tests/test_server.py`（新增 6 项，pytest 可收集）：轮次单调签发、
  带序号调额回包、**重开后旧轮调额/推进 409 且新轮状态不变**、
  **6 个 seq 并发乱序到达仍按序号生效**、无序号旧协议兼容、样例开新轮。
- `examples/verify_round_race.py`（新增，仅标准库）：对活服务跑
  A 两拍间调额 `[8,1]` 与实发上限、B 并发乱序、C 重开旧请求迟到。
- `tests/e2e_jsdom/harness.mjs`（新增）：用 jsdom 加载**真实
  `index.html` 与 `app.js`**、点击真实按钮、对真实 Flask 发请求，
  并可在 fetch 层挂起/乱序释放回包，覆盖页面级全部验收点。

## 3. 实测结果

环境：Debian 12 容器（无 Docker CLI/daemon、无 root、无 Chromium 系统库），
Python 3.11.2 + Flask 3.1.3 + pylsqpack 1.1.3（按 `requirements.txt` 安装），
Node v22.23.4 + jsdom 24.1.3。服务用与 Dockerfile 相同的命令启动：

```bash
python3 -m flask --app app.server run --host 127.0.0.1 --port 8000
```

### 3.1 既有自测无回归 + 新增协议测试

```
$ PYTHONPATH=. python3 tests/test_engine.py      -> 全部 10 项通过
$ PYTHONPATH=. python3 tests/test_inspector.py   -> 全部 6 项通过
$ PYTHONPATH=. python3 tests/test_server.py      -> 全部 6 项通过
$ PYTHONPATH=. python3 -m pytest tests/ -q       -> 22 passed
$ PYTHONPATH=. python3 examples/reproduce_blocking.py -> 断言全部通过 ✔
```

### 3.2 活服务核对脚本 `examples/verify_round_race.py`（rc=0）

- **A 两拍间调额**：会话额度 8；加一条长头请求；拍 0 记录
  `budget=8, bytes_sent=8`；调额 1；拍 1 记录 `budget=1, bytes_sent=1`；
  历史额度序列 `[8, 1]`，每拍实发不超过该拍额度；回包 `last_seq`
  与点击序号一致。8 项断言全 PASS。
- **B 并发乱序**：6 个调额请求（seq 1..6，目标额度
  `{1:8,2:1,3:24,4:16,5:32,6:4}`）用 Barrier 同时发出、线程启动顺序
  乱序；每个回包 `budget` 等于本 seq 设定值、`last_seq==seq`；最终
  `/api/state` 额度=4（最高序号）、`last_seq=6`。2 项全 PASS。
- **C 重开时旧请求迟到**：旧轮 `r25-...`（额度 8）→ 重开新轮
  `r26-...`（额度 1）；旧轮 tagged 调额（budget=99, seq=1）与旧轮推进
  （seq=2）均返回 **409 stale_round**；随后 `GET /api/state` 显示
  新轮 `r26-...`、`budget=1`、`tick=0`、`history=[]`。6 项全 PASS。

### 3.3 页面级 jsdom 演练（`tests/e2e_jsdom/harness.mjs`，38/38 通过）

在 fetch 层人为挂起 `/api/budget`、`/api/tick` 回包并按任意顺序释放，
驱动真实页面：

- **场景 0（用 git HEAD 中的基线旧 `app.js` 跑同一倒序脚本）**：
  8 先点、1 后点，先点回包晚到后，额度输入框 placeholder 被刷回 **`8`**
  —— 原样复现用户报告的 bug，证明演练确实能抓到该缺陷。
- **场景 1（修复后，同脚本）**：seq#2(1B) 回包先渲染（额度条=1、
  序号 #2），seq#1(8B) 晚到后额度条仍是
  “当前已知额度：1 字节/拍”，序号仍 #2；台账 #1 显示
  “✓ 已完成 …；回包到达顺序落后，画面已按更新的序号渲染”；输入框保留
  用户最后输入 1；无错误 toast。8 项全 PASS。
- **场景 2（两拍间调额）**：UI 点击 + 等待完成，历史表两拍额度严格
  `8,1`，实发分别 8B、1B（拍 0 分流 `request/0:8B`），拍状态条显示
  “✓ 推进 #4 已完成：第 1 拍完成：额度 1B，实发 1B”。4 项全 PASS。
- **场景 3（不等待回包的连点）**：同一同步段内连点
  调额 8 → 推进，拍 0 记录 `budget=8`（按点击顺序吃到新额度）；
  连点 暂停 → 推进，拍 1 历史末列=“暂停”、`#encoder-status` 显示
  已暂停；恢复后推进，拍 2=运行。台账序号 `#2 推进/#3 暂停/#4 推进`
  均完成。6 项全 PASS。
- **场景 4（重开时旧回包迟到）**：旧轮先推进出 1 拍 8B 历史；挂起旧轮
  调额 7B 回包；不等回包直接用开场额度 1 点“初始化会话”重开（第 14 轮
  → 第 15 轮）；新额度条=1、历史区显示“尚未推进任何拍”，旧在途动作
  台账即时标记“⊘ 旧轮作废 / 重开成功：旧轮在途操作作废”；随后才释放
  旧回包——轮次仍为第 15 轮、额度仍 1、旧拍历史没有被刷回；旧动作
  终态说明“回包属于重开前的旧轮，已丢弃，页面保持当前轮”。10 项全 PASS。
- **场景 5（重开时旧请求迟到，裸 HTTP）**：旧轮会话 → 新轮会话后，
  旧轮 `/api/budget` 返回 409 `stale_round`；新轮 `budget=1、tick=0`
  未被污染。2 项全 PASS。
- **场景 6（拍的等候/完成可见性）**：挂起推进回包后点击，
  `#tick-status` 为 pending 样式并显示“▶ 推进 #1：请求已发出，正在
  等候回包…”，按钮文案为“推进一拍 ▶（1 拍在途）”且 `disabled=false`，
  台账该拍为“等候回包”；此时点调额 5 立即生效（额度条=5）；释放拍
  回包后状态条转为“✓ 推进 #1 已完成：第 0 拍完成：额度 24B，实发 3B”，
  在途计数清除；历史仅 1 行且额度为拍执行时的 24B（调额点击在该拍之后），
  额度条保持 5B（落后快照未覆盖）。8 项全 PASS。

合计页面断言 **38 通过 / 0 失败**；服务端日志无 Traceback / 500。
`tests/e2e_jsdom/harness.mjs` 入库后的副本（路径改为仓库相对路径、场景 0
改为从 `git HEAD` 取基线前端）在同一服务上重跑，结果同样是
**38 通过 / 0 失败、rc=0**。

## 4. 改动核对清单

- [x] 额度 8→1 倒序回包不再改回 8（前端版本闸门 + 服务端序号）。
- [x] 推进/暂停/恢复按钮在倒序、连点、在途场景下行为正确，并有状态反馈。
- [x] 同页五类动作按本轮点击顺序生效（服务端 `(round,cid,seq)` 闸门，
      并发乱序实测仍有序）。
- [x] 两拍之间调额/暂停：前拍旧设置、后拍新设置（历史记录实测 `[8,1]`、
      暂停标记实测正确）。
- [x] 调额回包未到时推进可点；拍状态明确区分等候/完成。
- [x] 回包倒序时页面保持当前轮最新已知额度、队列、拍记录
      （闸门只渲染单调快照）。
- [x] 初始化/载入样例不等旧回包；重开后才到的旧轮请求服务端 409 作废、
      旧轮回包前端丢弃（两种“迟到”分别实测）。
- [x] 既有 16 项引擎/解析器自测与 `reproduce_blocking.py` 全部仍通过；
      新增 6 项服务协议测试，`pytest tests/` 共 22 passed。
- [x] `docker-compose.yml` / `Dockerfile` / `requirements.txt` 未改，
      Compose YAML 校验通过；服务以镜像内相同启动命令实测运行，
      `/` 与 `/static/app.js` 均为新版本。

## 5. 待补项 / 环境限制

1. **本沙箱无 Docker**：没有 `docker` CLI、没有 `/var/run/docker.sock`、
   非 root 且 user namespace 不可用（`unshare -Urn` 被拒），因此未能在此
   执行 `docker compose up --build`；已用 Dockerfile 中完全相同的
   `python -m flask --app app.server run --host 0.0.0.0 --port 8000`
   启动并完成全部 HTTP/页面演练。在有 Docker 的环境执行
   `docker compose up --build` 即可按 README 访问 http://localhost:8000
   复验（首次构建需访问 PyPI 拉取 flask/pylsqpack wheel）。
2. **未做真实 Chromium 冒烟**：沙箱缺少 libnss3/libgbm/libasound2 等
   浏览器运行库且无 root 安装；页面级验证使用 jsdom 执行真实
   `app.js`/`index.html` 并接真实服务（含点击、fetch、人为倒序），
   未覆盖真实浏览器的渲染/布局与 `crypto.randomUUID`（代码已有
   时间戳+随机串兜底）。建议在 Docker 环境用 Playwright 跑一次
   `tests/e2e_jsdom/harness.mjs` 同等脚本的真机冒烟。
3. 单进程单会话、全局 `STATE` 的既有边界不变；序号闸门按
   `(轮次, cid)` 隔离，多标签页不会互相阻塞，但跨标签页对同一会话的
   动作不保证全局点击顺序（题目限定“同一页内”）。
4. 序号缺口（某请求在客户端发出前就失败）有 5 秒等待后尽力放行的兜底；
   若后续要更强的严格性，可引入服务端持久化操作日志或前端队列重发。
5. 本次未提交 git（按约定仅在用户要求时提交）；工作区改动即本报告所列
   文件，新增文件均在 `/workspace` 内。
