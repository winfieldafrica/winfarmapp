#!/usr/bin/env python3
"""
Concurrency tests (added in M1; the baseline run_tests.py is unchanged).
Addendum §C.1 and the readiness review describe a four-way concurrent-write test that the supplied suite
did not contain. These tests run against the fixture database left by run_all.sh, as real concurrent
sessions (separate psql processes), and COMMIT their writes (the database is throwaway).

Usage (via `pnpm db:test`):  PGHOST=... PGUSER=postgres PGDATABASE=winfield_test python3 tests/concurrency_test.py
"""
import subprocess, sys, uuid

CYC_A1 = "00000000-0000-0000-0000-0000000000c1"
MGR_A1 = "00000000-0000-0000-0000-0000000000b2"
WORKERS, PER_WORKER = 4, 25


def psql():
    return subprocess.Popen(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def run_parallel(scripts):
    procs = [psql() for _ in scripts]
    for p, s in zip(procs, scripts):
        p.stdin.write(s)
        p.stdin.close()
    return [(p.wait(), p.stdout.read(), p.stderr.read()) for p in procs]


def one(sql):
    p = psql()
    out, err = p.communicate(sql)
    if p.returncode != 0:
        raise RuntimeError(err.strip())
    return out.strip()


def insert_as_manager(client_id):
    return (f"BEGIN; SET LOCAL ROLE app_api; SELECT set_config('app.user_id','{MGR_A1}',true);"
            f"INSERT INTO app.events(cycle_id,actor_id,type,occurred_at,payload,client_event_id) "
            f"VALUES ('{CYC_A1}','{MGR_A1}','work_log',now(),'{{\"concurrency\":true}}','{client_id}'); COMMIT;\n")


def test_four_way_concurrent_writes_keep_the_chain_intact():
    before = int(one(f"SELECT count(*) FROM app.events WHERE cycle_id='{CYC_A1}';"))
    scripts = ["".join(insert_as_manager(uuid.uuid4()) for _ in range(PER_WORKER)) for _ in range(WORKERS)]
    results = run_parallel(scripts)
    bad = [e for code, _, e in results if code != 0]
    assert not bad, f"a writer failed: {bad[0].strip()}"
    stats = one(f"SELECT count(*), min(seq), max(seq), count(DISTINCT seq) FROM app.events WHERE cycle_id='{CYC_A1}';")
    n, lo, hi, distinct = map(int, stats.split("|"))
    expected = before + WORKERS * PER_WORKER
    assert n == expected, f"expected {expected} events, found {n}"
    assert (lo, hi, distinct) == (1, n, n), f"sequence not contiguous: min={lo} max={hi} distinct={distinct} n={n}"
    ok = one(f"SELECT ok FROM app.verify_cycle_chain('{CYC_A1}');")
    assert ok == "t", "hash chain does not verify after concurrent writes"


def test_same_offline_retry_from_four_sessions_is_stored_once():
    cid = uuid.uuid4()
    results = run_parallel([insert_as_manager(cid) for _ in range(WORKERS)])
    ok = [r for r in results if r[0] == 0]
    dup = [r for r in results if r[0] != 0 and "duplicate key" in r[2]]
    assert len(ok) == 1, f"expected exactly one writer to succeed, got {len(ok)}"
    assert len(dup) == WORKERS - 1, f"other writers should fail as duplicates: {[r[2].strip() for r in results if r[0]]}"
    assert one(f"SELECT count(*) FROM app.events WHERE client_event_id='{cid}';") == "1"
    assert one(f"SELECT ok FROM app.verify_cycle_chain('{CYC_A1}');") == "t"


TESTS = [test_four_way_concurrent_writes_keep_the_chain_intact, test_same_offline_retry_from_four_sessions_is_stored_once]


def main():
    fails = 0
    for i, test in enumerate(TESTS, 1):
        name = test.__name__.removeprefix("test_").replace("_", " ")
        try:
            test()
            print(f"PASS  {i:02d}  {name}")
        except Exception as e:  # noqa: BLE001
            fails += 1
            print(f"FAIL  {i:02d}  {name}\n        {e}")
    print(f"\n{len(TESTS) - fails}/{len(TESTS)} passed")
    sys.exit(1 if fails else 0)


main()
