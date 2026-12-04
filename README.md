# QPACK 指令迟到阻塞模拟台

网关上线 HTTP/3 之前，用来回答一个问题：**QPACK 编码器指令迟到时，哪些请求会被卡住？卡多久？**

用 Flask 做控制台、pylsqpack 做真实 QPACK 编解码，把“网络”抽象成逐拍（tick）推进的字节调度器：
每个拍有统一的字节发送额度，请求头块、编码器指令、解码器反馈都按 pylsqpack 实际编码出的
**真实 QPACK 字节**入队，共享每拍额度；各流内部严格保序，编码器指令流可以随时暂停/恢复。

## 功能清单

| 需求 | 实现 |
| --- | --- |
| 开场设置阻塞流上限、每拍字节数 | 初始化表单 → `Decoder(capacity, max_blocked)` + 全局 `budget` |
| 逐拍推进 | “推进一拍”按钮 / `POST /api/tick`，每拍返回实发字节与分流明细 |
| 两拍之间加入请求头 | 任意时刻 `POST /api/request`，立即用 `Encoder.encode()` 真实编码入队 |
| 暂停/恢复编码器指令流 | `POST /api/encoder/pause|resume`，暂停期间指令继续排队但不发送 |
| 真实 QPACK 字节、共享额度、流内保序 | 所有字节来自 pylsqpack；固定调度顺序（请求流 ID 升序 → 编码器流 → 解码器流），同流按队列头发送 |
| 缺表项的流显示等待 | 解码器抛 `StreamBlocked` → 流状态 `waiting`，进入阻塞列表 |
| 能独立解码的流照常交付 | RIC=0 的自包含头块不依赖动态表，直接交付 |
| 表项到齐后继续解码 | `feed_encoder()` 返回解除阻塞的流 ID，`resume_header()` 恢复，**每条流只交付一次** |
| 解码器反馈送回编码器 | Section Acknowledgement / Insert Count Increment 字节进解码器流，占后续拍额度，`feed_decoder()` 回送 |
| 各流交付拍 + 每拍实发字节 | 历史表逐拍展示：额度、实发、分流字节、本拍交付、仍在等待 |
| 点击顺序即生效顺序 | 五类动作带 `cid/round/seq`，服务端按 `(轮次, 页面, 序号)` 放行；两拍间调额/暂停，前拍用旧设置、后拍用新设置 |
| 回包倒序 / 重开旧包作废 | 前端按 `round_no + last_seq` 版本闸门渲染，晚到的旧序号/旧轮回包一律不覆盖画面；重开后才到的旧轮请求服务端返回 409 且不改新会话；本轮动作台账逐条显示「等候回包 / 已完成 / 旧轮作废 / 失败」 |
| 阻塞复现样例 | “载入阻塞复现样例”一键编排；`examples/reproduce_blocking.py` 可脚本复现 |
| Docker Compose 启动 | `docker compose up --build`，访问 http://localhost:8000 |

另外内置 QPACK 字节解析器（`app/qpack_inspect.py`），可解析头块前缀（RIC/Base）、
Indexed/Literal 字段表示、编码器四类指令、解码器三类反馈，页面第 8 节可直接粘 HEX 解析。

## 实测得到的 ls-qpack 行为（pylsqpack 1.1.3）

模拟台不是手写状态机，所有字节交给 pylsqpack，因此能观察到真实编码器的启发式：

1. **第 1 次出现的 name+value**：只发字面量（头块 RIC=0，自包含，永不阻塞）。
2. **第 2 次完全相同出现**：生成 `Insert With Name Reference` 编码器指令，头块 RIC>0；
   指令若迟到，该流进入 `waiting`。
3. **第 3 次起**：头块直接引用动态表项，不再产生新指令，但仍依赖前面那条指令到达。
4. **风险流上限**：引用未确认表项的“风险流”数量达到协商的 `max_blocked` 后，编码器
   **主动回退为自包含字面量**（RIC=0），从源头保证不超过阻塞流上限；`max_blocked=0` 时完全不插表。
5. 编码器指令允许**分段到达**：半截指令期间流保持阻塞，补齐的当拍由 `feed_encoder` 解除。
6. 反馈字节由 `feed_header`/`resume_header` 的返回值给出（本版本 pylsqpack 无 `flush_userdata`），
   包含 Section Acknowledgement（`0x80` 前缀）与 Insert Count Increment（`0x40` 前缀）。

## 快速开始

### Docker Compose

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000
```

### 本地直接运行

```bash
python3 -m pip install -r requirements.txt
python3 -m flask --app app.server run --host 0.0.0.0 --port 8000
```

### 自测

```bash
PYTHONPATH=. python3 tests/test_engine.py      # 10 项：阻塞/恢复/额度/反馈/上限回退/分片
PYTHONPATH=. python3 tests/test_inspector.py   # 6 项：三类 QPACK 字节解析
PYTHONPATH=. python3 tests/test_server.py      # 6 项：轮次/序号排序/旧轮 409/旧协议兼容
PYTHONPATH=. python3 examples/reproduce_blocking.py  # 端到端阻塞复现脚本
# 起服务后核对“两拍间调额 + 重开旧请求迟到”：
PYTHONPATH=. python3 -m flask --app app.server run --host 127.0.0.1 --port 8000 &
python3 examples/verify_round_race.py http://127.0.0.1:8000
```

页面级的“回包倒序 / 旧回包迟到 / 拍状态等候-完成”演练（jsdom 驱动真实
`index.html` + `app.js` + 本服务，可人为挂起并乱序释放回包，38 项断言）：

```bash
cd tests/e2e_jsdom && npm install jsdom@24 && node harness.mjs
# 需先在仓库根目录启动上述 Flask 服务；可用 QPACK_BASE_URL 指向其它地址
```

脚本与实测记录见 [`FIX_REPORT.md`](FIX_REPORT.md)。

## 页面操作：手工复现一次阻塞

1. 开场填 `max_blocked=2`、`budget=24`，点“初始化会话”。
2. 加入两次完全相同的请求（`:path` 可不同，附加头相同，如 `x-trace-id: trace-demo-aaaa`）。
3. 点“暂停编码器指令流”。
4. 再加入一次带相同附加头的请求（会引用缺失表项）和一个不带自定义头的请求（自包含）。
5. 逐拍推进：引用缺失表项的流进入 **等待表项**，自包含流照常 **已交付**。
6. 点“恢复编码器指令流”继续推进：指令到齐当拍，等待中的流交付，解码器反馈随后占额度回送。
7. 历史表给出每拍实发字节与每个流的交付拍。

## HTTP API

| 方法/路径 | 作用 |
| --- | --- |
| `POST /api/session` `{max_blocked, budget}` | 初始化会话并开启新轮次，返回含 `round_no/round_id/last_seq` 的全量状态 |
| `GET  /api/state` | 全量状态（含 `round_no/round_id/last_seq`） |
| `POST /api/tick` | 推进一拍，返回本拍记录与新状态 |
| `POST /api/request` `{path, method?, headers?}` | 两拍之间加入请求（headers 支持数组或 `name: value` 多行文本） |
| `POST /api/encoder/pause` / `/resume` | 暂停/恢复编码器指令流 |
| `POST /api/budget` `{budget}` | 运行中调整每拍额度 |
| `POST /api/sample/blocking` | 一键载入阻塞复现样例（同样开启新轮次） |
| `GET  /api/decode?kind=header|encoder|decoder&hex=...` | QPACK 字节解析 |

五类动作的 POST body 可带可选并发字段 `cid`（页面实例 id）、`round`
（当前轮次 `round_id`）、`seq`（本页本轮点击序号，从 1 递增）：

* 服务端按 `(round, cid)` 的 `seq` 顺序放行——同一页的点击顺序就是
  服务端生效顺序；响应状态里的 `last_seq` 等于该动作序号。
* `round` 与当前会话不一致时返回 `409 {"stale_round": true, ...}` 且不修改
  新会话（重开后才到的旧轮请求作废）。
* 不带这三个字段的调用保持旧行为（立即执行），既有脚本与自测不受影响。

## 目录结构

```
app/
  engine.py          # 模拟引擎：会话、入队、逐拍调度、阻塞/恢复、反馈闭环；SimState 带轮次/序号
  qpack_inspect.py   # 展示用 QPACK 字节解析（无 Huffman 解码，只标注）
  server.py          # Flask 路由：轮次签发、(round,cid,seq) 顺序闸门、旧轮 409
  templates/index.html
  static/app.js, style.css
tests/               # 22 项自测：engine 10 + inspector 6 + server 协议 6
examples/reproduce_blocking.py
examples/verify_round_race.py  # 活服务核对：两拍间调额 / 并发乱序 / 旧轮请求迟到
FIX_REPORT.md        # 本次并发修复的内容、实测结果与待补项
Dockerfile, docker-compose.yml, requirements.txt
```

## 已知边界 / 待补项

- 单进程内存态、单会话：刷新/多用户共享同一状态；后续可加 session 隔离或持久化。
  序号闸门按 `(轮次, 页面 cid)` 隔离，多标签页不会互相卡死，但跨标签页对同一
  会话的动作仍共享同一状态、不保证跨页点击顺序（题目范围是“同一页内”）。
- 调度策略是固定的全局流顺序，未实现优先级帧、流级流量窗口；目标是教学可解释，不是真实网卡调度。
- 解析器不做 Huffman 解压，字符串以 hex + 长度标注（教学定位，避免再造一个完整解码器）。
- 动态表容量固定 4096 字节（`engine.TABLE_CAPACITY`），暂未在开场表单暴露。
- 未模拟连接关闭、`cancel_stream` 的 UI 入口（引擎依赖的 pylsqpack 已提供该原语，接线即可）。
- 序号闸门对“客户端在请求发出前失败造成的序号缺口”有 5 秒等待后尽力放行的兜底；
  正常点击相邻请求毫秒级到达，不受影响。
- 开发沙箱无 Docker CLI / daemon（也不允许 user namespace），未能在沙箱内执行
  `docker compose up`；已用与 Dockerfile 完全相同的启动命令
  （`python -m flask --app app.server run --host 0.0.0.0 --port 8000`）
  起服务，并用 `examples/verify_round_race.py` 与 jsdom 页面演练完成实测
  （详见 `FIX_REPORT.md`）。首次 `docker compose build` 需能访问 PyPI 拉取
  manylinux wheel；compose 文件与 Dockerfile 本次未改。
