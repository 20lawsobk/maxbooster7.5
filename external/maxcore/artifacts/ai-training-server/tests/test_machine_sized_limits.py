"""MaxCore works on as much at once as the machine can carry, and says so when it is full."""
import asyncio
import threading
import time

import pytest

from ai_model import adaptive_concurrency as limits


@pytest.fixture
def machine(monkeypatch):
    def set_to(cores, free_gb):
        monkeypatch.setattr(limits, "usable_cpu_count", lambda: cores)
        monkeypatch.setattr(limits, "available_memory_bytes", lambda: int(free_gb * 1024 ** 3))
    return set_to


def test_the_real_limits_fit_the_machine(machine):
    machine(4, 6)
    for gate, most in ((limits.INFERENCE_GATE, 8), (limits.RENDER_GATE, 4)):
        gate._last_refresh = float("-inf")
        assert 1 <= gate.capacity <= most, gate.stats()


def test_a_large_machine_is_used_completely(machine, monkeypatch):
    for cores, free_gb in ((16, 40), (128, 1024)):
        machine(cores, free_gb)
        for gate, most in ((limits.INFERENCE_GATE, cores * 2), (limits.RENDER_GATE, cores)):
            gate._last_refresh = float("-inf")
            assert gate.capacity == most, gate.stats()
            assert gate.stats()["max_capacity"] is None
        assert limits.most_requests() == cores * 50
    machine(1, 2)
    assert limits.most_requests() == 200
    monkeypatch.setenv("MAXCORE_MAX_REQUESTS", "30")
    assert limits.most_requests() == 30
    for gate in (limits.INFERENCE_GATE, limits.RENDER_GATE):
        gate._last_refresh = float("-inf")


def test_little_memory_means_fewer_at_once_but_never_none(machine):
    machine(16, 8)
    gate = limits.AdaptiveGate("trial", mem_per_slot_gb=1, min_capacity=2, max_capacity=64, refresh_interval=0)
    assert gate.capacity == 8
    machine(16, 0.1)
    assert gate.capacity == 2


def test_running_work_does_not_count_its_own_memory_twice(machine):
    machine(16, 4)
    gate = limits.AdaptiveGate("trial", mem_per_slot_gb=1, max_capacity=64, refresh_interval=0)
    for _ in range(3):
        assert gate.acquire(timeout=0)
    machine(16, 1)  # the three took their share; one more fits
    assert gate.capacity == 4


def test_no_more_than_the_limit_ever_run_together(machine):
    machine(3, 64)
    gate = limits.AdaptiveGate("trial", mem_per_slot_gb=0.1, max_capacity=64)
    running, most, lock = 0, 0, threading.Lock()

    def work():
        nonlocal running, most
        with gate.slot():
            with lock:
                running += 1
                most = max(most, running)
            time.sleep(0.005)
            with lock:
                running -= 1

    threads = [threading.Thread(target=work) for _ in range(40)]
    [thread.start() for thread in threads]
    [thread.join(20) for thread in threads]
    assert most == 3 and gate.stats()["active"] == 0


def _visit(app, path):
    async def run():
        said = []

        async def send(message):
            said.append(message)
        await app({"type": "http", "path": path}, None, send)
        return said
    return run()


def test_a_full_house_is_refused_at_once_and_opens_again():
    async def scenario():
        door = asyncio.Event()

        async def slow(scope, receive, send):
            if scope["path"] == "/slow":
                await door.wait()
            await send({"type": "http.response.start", "status": 200, "headers": []})

        app = limits.RequestLimit(slow, limit=2)
        accepted = [asyncio.create_task(_visit(app, "/slow")) for _ in range(2)]
        await asyncio.sleep(0)
        refused = await asyncio.wait_for(_visit(app, "/api/generate/content"), 1)
        assert refused[0]["status"] == 503 and dict(refused[0]["headers"])[b"retry-after"] == b"2"
        assert (await _visit(app, "/api/health"))[0]["status"] == 200, "health checks always get in"
        door.set()
        assert [(await task)[0]["status"] for task in accepted] == [200, 200], "accepted work is finished"
        assert (await _visit(app, "/quick"))[0]["status"] == 200
        assert app.active == 0 and app.refused == 1
    asyncio.run(scenario())


def test_a_failing_request_gives_its_place_back():
    async def broken(scope, receive, send):
        raise RuntimeError("synthetic")

    async def scenario():
        app = limits.RequestLimit(broken, limit=1)
        for _ in range(3):
            with pytest.raises(RuntimeError):
                await _visit(app, "/x")
        assert app.active == 0
    asyncio.run(scenario())
