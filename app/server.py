"""Flask 入口：QPACK 指令迟到阻塞模拟台。

页面与 JSON API 共用同一个进程内 SimState（加锁），适合单机教学演示。

并发与轮次约定（修复“回包倒序把旧额度刷回页面”）：

* 每次 ``POST /api/session`` 或 ``POST /api/sample/blocking`` 都会开启一个
  新的**轮次**（``round_no`` 单调递增、``round_id`` 唯一）。
* 页面内的调额 / 加请求 / 暂停 / 恢复 / 推进五类动作都带
  ``cid``（页面实例）、``round``（当前轮次）、``seq``（本页本轮点击序号，
  从 1 递增）。
* 服务端用 ``ActionGuard`` 按 ``(round, cid)`` 的 seq 顺序放行，保证
  “同一页按点击顺序生效”：两次推进之间先调额，则前一拍用旧额度、后一拍
  用新额度。
* 轮次不匹配的迟到请求（重开前发出、重开后才到服务端）一律返回 409 且
  不触碰新会话；页面侧同样按 ``round_no/last_seq`` 丢弃倒序或旧轮回包。
* 不带 ``round/seq`` 的直接 API 调用保持旧行为（立即执行），兼容脚本与自测。
"""

from __future__ import annotations

import threading
import time
import uuid

from flask import Flask, jsonify, render_template, request

from . import engine
from . import qpack_inspect as qi

app = Flask(__name__)
_LOCK = threading.RLock()
STATE: engine.SimState | None = None

# 动作序号闸门：key=(round_id, cid) -> 下一个应放行的 seq。
_SEQ_COND = threading.Condition()
_SEQ_GATES: dict[tuple[str, str], int] = {}
_ROUND_COUNTER = 0

# 序号缺口最多等待多久（秒）。正常点击的相邻请求毫秒级到达；
# 超时说明前一个请求在客户端就失败了，此时尽力放行，避免整页动作卡死。
_SEQ_GAP_WAIT_SECONDS = 5.0


def _require_state() -> engine.SimState:
    if STATE is None:
        raise engine.EngineError("会话尚未初始化，请先设置开场参数")
    return STATE


def _mint_round(state: engine.SimState) -> engine.SimState:
    """为新会话分配单调轮次号与唯一轮次 id（调用方需持有 _LOCK）。"""
    global _ROUND_COUNTER
    _ROUND_COUNTER += 1
    state.round_no = _ROUND_COUNTER
    state.round_id = f"r{_ROUND_COUNTER}-{uuid.uuid4().hex[:8]}"
    state.last_seq = 0
    return state


def _stale_response(round_tag: str):
    """旧轮迟到请求：作废，不修改当前会话。"""
    with _LOCK:
        current = STATE.to_dict() if STATE is not None else None
    return (
        jsonify({
            "error": "会话已重开，该旧轮操作已作废",
            "stale_round": True,
            "round": round_tag,
            "state": current,
        }),
        409,
    )


class ActionGuard:
    """动作执行守卫：可选的轮次校验 + 点击序号排序 + 全局状态锁。

    用法::

        with ActionGuard(body) as guard:
            if guard.stale:
                return _stale_response(guard.round_tag)
            state = guard.state
            ... 修改 state 并构造响应 ...

    进入时即持有 ``_LOCK``，直到 ``__exit__`` 才释放，因此“轮次复核 +
    状态修改 + 序列化”在同一把锁内完成，重开不可能插在中间。
    """

    def __init__(self, body: dict | None):
        self.body = body if isinstance(body, dict) else {}
        self.round_tag = self.body.get("round")
        self.seq: int | None = None
        self.cid = str(self.body.get("cid") or "")
        self.tagged = self.round_tag is not None and self.body.get("seq") is not None
        self.state: engine.SimState | None = None
        self.stale = False
        self.round_tag_str = str(self.round_tag) if self.round_tag is not None else ""
        self._turn_won = False
        self._lock_held = False

    def __enter__(self) -> "ActionGuard":
        if not self.tagged:
            _LOCK.acquire()
            try:
                self.state = _require_state()
            except Exception:
                _LOCK.release()
                raise
            self._lock_held = True
            return self

        try:
            self.seq = int(self.body.get("seq"))
        except (TypeError, ValueError):
            raise engine.EngineError("seq 必须是正整数")
        if self.seq < 1:
            raise engine.EngineError("seq 必须是正整数")

        self._wait_for_turn()

        _LOCK.acquire()
        self._lock_held = True
        state = STATE
        if state is None:
            _LOCK.release()
            self._lock_held = False
            raise engine.EngineError("会话尚未初始化，请先设置开场参数")
        if state.round_id != self.round_tag_str:
            # 等待序号期间或拿到锁之前发生了重开：旧轮操作作废。
            self.stale = True
            self.state = state
            return self
        self.state = state
        return self

    def _wait_for_turn(self) -> None:
        key = (self.round_tag_str, self.cid)
        deadline = time.monotonic() + _SEQ_GAP_WAIT_SECONDS
        with _SEQ_COND:
            while _SEQ_GATES.get(key, 1) != self.seq:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                _SEQ_COND.wait(timeout=min(0.5, remaining))
            self._turn_won = True

    def __exit__(self, exc_type, exc, tb) -> bool:
        try:
            if self.tagged and self._turn_won and self.seq is not None:
                key = (self.round_tag_str, self.cid)
                with _SEQ_COND:
                    # 仅当本序号正是闸门期望值时推进，避免重复/异常请求打乱顺序。
                    if _SEQ_GATES.get(key, 1) == self.seq:
                        _SEQ_GATES[key] = self.seq + 1
                    _SEQ_COND.notify_all()
        finally:
            if self._lock_held:
                _LOCK.release()
                self._lock_held = False
        return False


@app.errorhandler(engine.EngineError)
def _engine_error(exc: Exception):
    return jsonify({"error": str(exc)}), 400


@app.get("/")
def index():
    return render_template("index.html")


@app.post("/api/session")
def create_session():
    """开场：阻塞流数上限 + 每拍可发字节数。每次调用开启新轮次。"""
    global STATE
    body = request.get_json(force=True, silent=True) or {}
    max_blocked = int(body.get("max_blocked", 2))
    budget = int(body.get("budget", 32))
    with _LOCK:
        state = engine.create_session(max_blocked, budget)
        _mint_round(state)
        STATE = state
        return jsonify(STATE.to_dict())


@app.get("/api/state")
def get_state():
    with _LOCK:
        return jsonify(_require_state().to_dict())


@app.post("/api/tick")
def tick():
    """推进一拍。带 round/seq 时按点击序号排序并做轮次校验。"""
    body = request.get_json(force=True, silent=True) or {}
    with ActionGuard(body) as guard:
        if guard.stale:
            return _stale_response(guard.round_tag_str)
        state = guard.state
        record = engine.advance_tick(state)
        if guard.seq is not None:
            state.last_seq = guard.seq
        payload: dict = {"tick_record": record, "state": state.to_dict()}
        if guard.seq is not None:
            payload["seq"] = guard.seq
            payload["round"] = state.round_id
        return jsonify(payload)


@app.post("/api/request")
def add_request():
    """两拍之间加入请求头。body: {path, method?, headers?}"""
    body = request.get_json(force=True, silent=True) or {}
    with ActionGuard(body) as guard:
        if guard.stale:
            return _stale_response(guard.round_tag_str)
        state = guard.state
        path = str(body.get("path", "/"))
        method = str(body.get("method", "GET"))
        extra = _parse_extra_headers(body.get("headers"))
        sid = engine.add_request(state, path, extra, method=method)
        if guard.seq is not None:
            state.last_seq = guard.seq
        payload = {"stream_id": sid, "state": state.to_dict()}
        if guard.seq is not None:
            payload["seq"] = guard.seq
            payload["round"] = state.round_id
        return jsonify(payload)


@app.post("/api/encoder/pause")
def encoder_pause():
    with ActionGuard(request.get_json(force=True, silent=True) or {}) as guard:
        if guard.stale:
            return _stale_response(guard.round_tag_str)
        state = guard.state
        engine.set_encoder_paused(state, True)
        if guard.seq is not None:
            state.last_seq = guard.seq
        data = state.to_dict()
        if guard.seq is not None:
            data["seq"] = guard.seq
            data["round"] = state.round_id
        return jsonify(data)


@app.post("/api/encoder/resume")
def encoder_resume():
    with ActionGuard(request.get_json(force=True, silent=True) or {}) as guard:
        if guard.stale:
            return _stale_response(guard.round_tag_str)
        state = guard.state
        engine.set_encoder_paused(state, False)
        if guard.seq is not None:
            state.last_seq = guard.seq
        data = state.to_dict()
        if guard.seq is not None:
            data["seq"] = guard.seq
            data["round"] = state.round_id
        return jsonify(data)


@app.post("/api/budget")
def update_budget():
    with ActionGuard(request.get_json(force=True, silent=True) or {}) as guard:
        if guard.stale:
            return _stale_response(guard.round_tag_str)
        state = guard.state
        body = guard.body
        engine.set_budget(state, int(body.get("budget", state.budget)))
        if guard.seq is not None:
            state.last_seq = guard.seq
        data = state.to_dict()
        if guard.seq is not None:
            data["seq"] = guard.seq
            data["round"] = state.round_id
        return jsonify(data)


@app.post("/api/sample/blocking")
def sample_blocking():
    """一键载入可重现阻塞的样例（只入队，不推进；随后逐拍点击即可观察）。

    与“初始化会话”一样开启全新轮次：重开前在途的旧轮动作之后到达时
    会被 ActionGuard / 前端轮次闸门作废。
    """
    global STATE
    body = request.get_json(force=True, silent=True) or {}
    max_blocked = int(body.get("max_blocked", 2))
    budget = int(body.get("budget", 24))
    with _LOCK:
        state = engine.create_session(max_blocked, budget)
        _mint_round(state)
        STATE = state
        # ls-qpack 的启发式（实测）：
        #   第 1 次出现的 name+value 只发字面量（自包含，RIC=0）；
        #   第 2 次出现时产生 Insert With Name Reference 指令，头块 RIC>0；
        #   第 3 次起头块直接引用动态表项；
        #   引用未确认表项的“风险流”数量达到 max_blocked 后，编码器回退为
        #   自包含字面量（RIC=0），从源头避免超过协商的阻塞流上限。
        warm = [("x-trace-id", "trace-block-demo-aaaa-1111")]
        engine.add_request(STATE, "/warmup-1", warm)
        engine.add_request(STATE, "/warmup-2", warm)
        engine.set_encoder_paused(STATE, True)
        # 暂停期间：插入指令滞留在编码器流上，后续相同请求的头块引用缺失表项 -> 等待
        engine.add_request(STATE, "/blocked-a", warm)
        # 这条请求不引用任何缺失表项（全新短字段走字面量），应照常交付。
        engine.add_request(STATE, "/independent", method="GET")
        STATE.log_event(
            "sample",
            "样例已载入：恢复编码器流并继续推进，即可看到 blocked-a 表项到齐后交付；"
            "把开场 max_blocked 调大后可再加入相同请求观察更多并发阻塞流")
        return jsonify(STATE.to_dict())


@app.get("/api/decode")
def decode_bytes():
    """解析任意 QPACK 字节用于展示。?kind=header|encoder|decoder&hex=..."""
    kind = request.args.get("kind", "header")
    hex_text = (request.args.get("hex") or "").replace(" ", "").strip()
    try:
        data = bytes.fromhex(hex_text)
    except ValueError:
        return jsonify({"error": "非法十六进制"}), 400
    parser = {
        "header": qi.parse_header_block,
        "encoder": qi.parse_encoder_stream,
        "decoder": qi.parse_decoder_stream,
    }.get(kind)
    if parser is None:
        return jsonify({"error": "kind 必须是 header/encoder/decoder"}), 400
    return jsonify(parser(data).to_dict())


def _parse_extra_headers(raw) -> list[tuple[str, str]]:
    """支持 [["name","value"], ...] 或 "name: value\\n..." 两种形式。"""
    if not raw:
        return []
    if isinstance(raw, list):
        out = []
        for item in raw:
            if not (isinstance(item, (list, tuple)) and len(item) == 2):
                raise engine.EngineError("headers 数组元素必须是 [name, value]")
            out.append((str(item[0]), str(item[1])))
        return out
    if isinstance(raw, str):
        out = []
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            if ":" not in line:
                raise engine.EngineError(f"无法解析头字段行：{line!r}（需要 name: value）")
            name, value = line.split(":", 1)
            out.append((name.strip(), value.strip()))
        return out
    raise engine.EngineError("headers 必须是数组或 name: value 多行文本")


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=8000, debug=False, threaded=True)
