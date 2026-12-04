"""端到端核对轮次/序号协议（针对真实运行的 HTTP 服务，仅用标准库）。

用法：
    # 终端 1：用与 Dockerfile 相同的启动命令起服务
    PYTHONPATH=. python3 -m flask --app app.server run --host 127.0.0.1 --port 8000
    # 或：docker compose up --build
    # 终端 2：
    python3 examples/verify_round_race.py [base_url]

核对三件事：
  A. 两拍之间调额：前一拍记录的额度是旧值 8B，调为 1B 后的后一拍是新值 1B，
     且每拍实发不超过该拍额度（带点击序号，服务端按序生效）。
  B. 同一页的多个调额请求并发、乱序到达：服务端仍按 seq 顺序应用，最终额度
     等于最高序号设定值。
  C. 重开后“旧请求迟到”：旧轮 tagged 请求返回 409 stale_round，新会话的
     额度 / 拍数 / 历史完全不被污染。

“旧回包迟到”（响应倒序覆盖页面）由 tests/ 之外的 jsdom 页面演练脚本验证，
见本次修复报告中的实测记录。
"""

from __future__ import annotations

import json
import sys
import threading
import urllib.error
import urllib.request

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 2 else "http://127.0.0.1:8000"
CID = "verify-round-race-script"
failures: list[str] = []


def call(method: str, path: str, payload: dict | None = None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode())


def check(name: str, ok: bool, detail: str = "") -> None:
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


class PageSeq:
    """模拟页面：本轮点击序号从 1 递增。"""

    def __init__(self, round_id: str):
        self.round_id = round_id
        self.n = 0

    def next(self) -> int:
        self.n += 1
        return self.n

    def tag(self, **extra) -> dict:
        return {"cid": CID, "round": self.round_id, "seq": self.next(), **extra}


def scenario_a_budget_between_ticks() -> None:
    print("\n=== A. 两拍之间调额：8B ->（拍0）-> 改 1B ->（拍1）===")
    status, s = call("POST", "/api/session", {"max_blocked": 2, "budget": 8})
    assert status == 200, s
    seq = PageSeq(s["round_id"])

    # 加一条带较长自定义头的请求，让拍内确实有字节可发
    status, r = call("POST", "/api/request", seq.tag(
        path="/race-budget", method="GET",
        headers="x-race-long: " + "a" * 48))
    check("A0 加请求成功", status == 200, f"stream={r.get('stream_id')}")

    status, r0 = call("POST", "/api/tick", seq.tag())
    h0 = r0["tick_record"]
    check("A1 拍0 额度为旧值 8B", h0["budget"] == 8, f"record.budget={h0['budget']}")
    check("A2 拍0 实发不超过 8B", h0["bytes_sent"] <= 8, f"sent={h0['bytes_sent']}")
    check("A3 拍0 回包 last_seq 与点击序号一致", r0["state"]["last_seq"] == seq.n,
          f"last_seq={r0['state']['last_seq']} seq={seq.n}")

    status, r = call("POST", "/api/budget", seq.tag(budget=1))
    check("A4 调额为 1B 成功", status == 200 and r["budget"] == 1, f"budget={r.get('budget')}")

    status, r1 = call("POST", "/api/tick", seq.tag())
    h1 = r1["tick_record"]
    check("A5 拍1 额度为新值 1B", h1["budget"] == 1, f"record.budget={h1['budget']}")
    check("A6 拍1 实发不超过 1B", h1["bytes_sent"] <= 1, f"sent={h1['bytes_sent']}")
    check("A7 两拍历史额度顺序 [8,1]",
          [h["budget"] for h in r1["state"]["history"][-2:]] == [8, 1],
          str([h["budget"] for h in r1["state"]["history"]]))


def scenario_b_concurrent_scramble() -> None:
    print("\n=== B. 并发乱序调额：6 个 seq 同时发出，服务端按点击序号生效 ===")
    status, s = call("POST", "/api/session", {"max_blocked": 2, "budget": 100})
    assert status == 200, s
    rid = s["round_id"]
    values = {1: 8, 2: 1, 3: 24, 4: 16, 5: 32, 6: 4}
    order = [6, 1, 5, 2, 4, 3]  # 线程启动/提交的乱序
    results: dict[int, tuple[int, dict]] = {}
    barrier = threading.Barrier(len(order))

    def worker(seq: int) -> None:
        barrier.wait()
        status, data = call("POST", "/api/budget",
                            {"cid": CID + "-b", "round": rid, "seq": seq,
                             "budget": values[seq]})
        results[seq] = (status, data)

    threads = [threading.Thread(target=worker, args=(q,)) for q in order]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    ok = True
    detail = []
    for q in sorted(values):
        st, d = results[q]
        good = st == 200 and d.get("budget") == values[q] and d.get("last_seq") == q
        ok &= good
        detail.append(f"seq{q}->{d.get('budget')}(last={d.get('last_seq')},http={st})")
    check("B1 每个乱序回包都按自己的 seq 生效", ok, "; ".join(detail))

    _, cur = call("GET", "/api/state")
    check("B2 最终额度=最高序号设定值 4B", cur["budget"] == values[6],
          f"final budget={cur['budget']} last_seq={cur['last_seq']}")


def scenario_c_late_old_request() -> None:
    print("\n=== C. 重开时旧请求迟到：旧轮请求必须作废 ===")
    _, old = call("POST", "/api/session", {"max_blocked": 2, "budget": 8})
    old_rid = old["round_id"]
    _, new = call("POST", "/api/session", {"max_blocked": 2, "budget": 1})
    new_rid = new["round_id"]
    check("C0 两轮 id 不同", old_rid != new_rid, f"{old_rid} -> {new_rid}")

    st, d = call("POST", "/api/budget",
                 {"cid": CID + "-c", "round": old_rid, "seq": 1, "budget": 99})
    check("C1 旧轮迟到调额返回 409 stale_round",
          st == 409 and d.get("stale_round") is True, f"http={st} body={d.get('error')}")

    st, d = call("POST", "/api/tick", {"cid": CID + "-c", "round": old_rid, "seq": 2})
    check("C2 旧轮迟到推进返回 409", st == 409 and d.get("stale_round") is True,
          f"http={st} body={d.get('error')}")

    _, cur = call("GET", "/api/state")
    check("C3 新轮额度仍为 1B（未被旧请求改写）", cur["budget"] == 1, f"budget={cur['budget']}")
    check("C4 新轮拍数仍为 0、历史为空", cur["tick"] == 0 and cur["history"] == [],
          f"tick={cur['tick']} history={len(cur['history'])}")
    check("C5 当前轮次仍是新轮", cur["round_id"] == new_rid, cur["round_id"])


def main() -> int:
    print(f"目标服务：{BASE}")
    try:
        status, _ = call("GET", "/api/state")
    except Exception as exc:  # noqa: BLE001
        print(f"无法连接 {BASE}：{exc}\n请先启动服务（见脚本头部用法）。")
        return 2
    # 没有会话也没关系，三个场景都会自己开轮。
    scenario_a_budget_between_ticks()
    scenario_b_concurrent_scramble()
    scenario_c_late_old_request()

    print("\n" + ("=" * 60))
    if failures:
        print(f"核对失败 {len(failures)} 项：{failures}")
        return 1
    print("服务端轮次/序号核对全部通过 ✔（页面回包倒序场景见 jsdom 演练记录）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
