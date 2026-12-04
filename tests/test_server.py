"""服务端轮次 / 点击序号 / 旧轮作废协议自测。

直接运行：PYTHONPATH=. python3 tests/test_server.py
覆盖：
  * 初始化 / 载入样例开启单调新轮次；
  * 带 round+seq 的动作按序号生效（并发乱序到达也不改变点击顺序）；
  * 重开后迟到的旧轮请求返回 409 且不触碰新会话；
  * 不带序号的旧式 API 调用保持兼容。
"""

import json
import threading
from concurrent.futures import ThreadPoolExecutor

from app.server import app


def _post(client, path, payload=None):
    return client.post(path, data=json.dumps(payload or {}),
                       content_type="application/json")


def test_session_mints_monotonic_round():
    client = app.test_client()
    r1 = _post(client, "/api/session", {"max_blocked": 2, "budget": 8})
    assert r1.status_code == 200, r1.get_data(as_text=True)
    s1 = r1.get_json()
    assert s1["round_no"] >= 1 and s1["round_id"].startswith(f"r{s1['round_no']}-")
    assert s1["last_seq"] == 0 and s1["budget"] == 8

    r2 = _post(client, "/api/session", {"max_blocked": 2, "budget": 1})
    s2 = r2.get_json()
    assert s2["round_no"] == s1["round_no"] + 1
    assert s2["round_id"].startswith(f"r{s2['round_no']}-")
    assert s2["round_id"] != s1["round_id"]
    assert s2["budget"] == 1
    print(f"OK 开轮：第 {s1['round_no']} 轮 {s1['round_id']} -> 第 {s2['round_no']} 轮 {s2['round_id']}")


def test_tagged_budget_applies_and_reports_seq():
    client = app.test_client()
    s = _post(client, "/api/session", {"budget": 32}).get_json()
    rid = s["round_id"]
    r = _post(client, "/api/budget", {"budget": 8, "round": rid, "cid": "tab-x", "seq": 1})
    assert r.status_code == 200, r.get_data(as_text=True)
    d = r.get_json()
    assert d["budget"] == 8 and d["last_seq"] == 1 and d["seq"] == 1
    print("OK 带序号调额：回包携带 last_seq=1、budget=8")


def test_stale_round_request_after_reopen_is_voided():
    """重开成功后才到的旧轮请求必须作废，新会话状态原样保留。"""
    client = app.test_client()
    old = _post(client, "/api/session", {"max_blocked": 2, "budget": 8}).get_json()
    old_rid = old["round_id"]

    new = _post(client, "/api/session", {"max_blocked": 2, "budget": 1}).get_json()
    new_rid = new["round_id"]
    assert new_rid != old_rid

    # 旧轮的调额请求迟到
    r_budget = _post(client, "/api/budget",
                     {"budget": 99, "round": old_rid, "cid": "page-1", "seq": 1})
    assert r_budget.status_code == 409, r_budget.get_data(as_text=True)
    body = r_budget.get_json()
    assert body["stale_round"] is True

    # 旧轮的推进请求迟到：不得推进新会话
    r_tick = _post(client, "/api/tick",
                   {"round": old_rid, "cid": "page-1", "seq": 2})
    assert r_tick.status_code == 409

    cur = client.get("/api/state").get_json()
    assert cur["round_id"] == new_rid
    assert cur["budget"] == 1, f"新会话额度被旧轮请求改写: {cur['budget']}"
    assert cur["tick"] == 0 and cur["history"] == []
    print("OK 旧轮迟到请求（调额/推进）均 409 作废，新轮额度=1、拍数=0 未被污染")

    # 新轮自己的带序号动作正常生效
    r = _post(client, "/api/budget",
              {"budget": 2, "round": new_rid, "cid": "page-1", "seq": 1})
    assert r.status_code == 200 and r.get_json()["budget"] == 2
    print("OK 新轮带序号动作正常生效")


def test_seq_gate_orders_concurrent_scrambled_requests():
    """同一页的 seq 即使并发、乱序到达服务端，也必须按 seq 顺序生效。"""
    client = app.test_client()
    s = _post(client, "/api/session", {"budget": 100}).get_json()
    rid = s["round_id"]
    # seq -> 该序号要设置的额度（互不相同，便于判定最终生效者）
    values = {1: 8, 2: 1, 3: 24, 4: 16, 5: 32, 6: 4}
    results: dict[int, dict] = {}
    barrier = threading.Barrier(len(values))

    def worker(seq: int):
        barrier.wait()  # 尽量同时发出，制造乱序到达
        resp = _post(client, "/api/budget",
                     {"budget": values[seq], "round": rid, "cid": "same-page", "seq": seq})
        results[seq] = (resp.status_code, resp.get_json())

    with ThreadPoolExecutor(max_workers=len(values)) as pool:
        list(pool.map(worker, values.keys()))

    for seq, (status, data) in results.items():
        assert status == 200, (seq, status, data)
        # 每个回包序列化时，该序号已按顺序应用：其 budget 就是本序号设定值，
        # last_seq 等于自己的 seq。
        assert data["budget"] == values[seq], (seq, data["budget"], values[seq])
        assert data["last_seq"] == seq, (seq, data["last_seq"])

    final = client.get("/api/state").get_json()
    assert final["budget"] == values[max(values)], final["budget"]
    assert final["last_seq"] == max(values)
    print(f"OK 并发乱序 {len(values)} 个调额按 seq 生效，最终额度={final['budget']}B（最高序号）")


def test_untagged_api_calls_still_work():
    """不带 round/seq 的旧式调用（脚本/README API）保持兼容。"""
    client = app.test_client()
    _post(client, "/api/session", {"budget": 12})
    r = _post(client, "/api/budget", {"budget": 7})
    assert r.status_code == 200 and r.get_json()["budget"] == 7
    r = _post(client, "/api/encoder/pause", {})
    assert r.status_code == 200 and r.get_json()["encoder_paused"] is True
    r = _post(client, "/api/encoder/resume", {})
    assert r.status_code == 200 and r.get_json()["encoder_paused"] is False
    r = _post(client, "/api/tick", {})
    assert r.status_code == 200 and r.get_json()["tick_record"]["tick"] == 0
    print("OK 无序号旧协议（budget/pause/resume/tick）全部兼容")


def test_sample_opens_fresh_round_with_content():
    client = app.test_client()
    before = _post(client, "/api/session", {"budget": 24}).get_json()
    r = _post(client, "/api/sample/blocking", {"max_blocked": 2, "budget": 24})
    assert r.status_code == 200
    s = r.get_json()
    assert s["round_no"] == before["round_no"] + 1
    assert len(s["streams"]) == 4
    assert s["encoder_paused"] is True
    print(f"OK 载入样例开启第 {s['round_no']} 轮，含 4 条样例流且编码器暂停")


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
    print(f"\n全部 {len(tests)} 项服务端协议自测通过 ✔")
