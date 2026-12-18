import json
import unittest
from pathlib import Path

import versimo
from versimo.posthog import rollout_from_flag

VECTORS = json.loads((Path(__file__).resolve().parents[3] / "spec" / "vectors.json").read_text("utf-8"))


class VectorTests(unittest.TestCase):
    def test_bucket(self):
        for c in VECTORS["bucket"]:
            with self.subTest(module=c["module"], user=c["userId"][:20]):
                self.assertEqual(versimo.bucket_for(c["module"], c["userId"]), c["bucket"])

    def test_resolve(self):
        for c in VECTORS["resolve"]:
            with self.subTest(c["name"]):
                r = versimo.resolve(c["record"], c["userId"])
                e = c["expected"]
                self.assertEqual((r.version, r.channel, r.reason, r.bucket), (e["version"], e["channel"], e["reason"], e["bucket"]))

    def test_transitions(self):
        for c in VECTORS["transitions"]:
            with self.subTest(c["name"]):
                kw = {"now": c["now"], "by": c.get("by"), "reason": c.get("reason")}
                args = c["args"]

                def run():
                    if c["op"] == "promote":
                        return versimo.promote(c["record"], **kw)
                    if c["op"] == "rollback":
                        return versimo.rollback(c["record"], **kw)
                    if c["op"] == "setRollout":
                        return versimo.set_rollout(c["record"], args["n"], **kw)
                    return versimo.draft_next(c["record"], args["version"], patch=bool(args.get("patch")), **kw)

                if "error" in c:
                    with self.assertRaises(versimo.VersimoError) as ctx:
                        run()
                    self.assertEqual(ctx.exception.code, c["error"])
                else:
                    before = json.dumps(c["record"], sort_keys=True)
                    self.assertEqual(run(), c["expected"])
                    self.assertEqual(json.dumps(c["record"], sort_keys=True), before, "input was changed")

    def test_validation(self):
        for c in VECTORS["validation"]:
            with self.subTest(c["name"]):
                r = versimo.validate_record(c["record"])
                self.assertEqual(r.ok, c["ok"])
                self.assertEqual([e.split(" ")[0] for e in r.errors], c["errors"])

    def test_health(self):
        for c in VECTORS["health"]:
            with self.subTest(c["name"]):

                def run():
                    return versimo.check_health(
                        c["record"], c["checks"], c["observation"], by=c.get("by"), now=c["now"]
                    )

                if "error" in c:
                    with self.assertRaises(versimo.VersimoError) as ctx:
                        run()
                    self.assertEqual(ctx.exception.code, c["error"])
                    continue
                before = json.dumps(c["record"], sort_keys=True)
                r = run()
                e = c["expected"]
                self.assertEqual(r.record, e["record"])
                self.assertEqual(r.verdict.healthy, e["verdict"]["healthy"])
                self.assertEqual(r.verdict.failures, e["verdict"]["failures"])
                self.assertEqual(r.rolled_back, e["rolledBack"])
                self.assertEqual(json.dumps(c["record"], sort_keys=True), before, "input was changed")

    def test_semver(self):
        for c in VECTORS["semver"]["compare"]:
            with self.subTest(a=c["a"], b=c["b"]):
                self.assertEqual(versimo.compare_semver(c["a"], c["b"]), c["expected"])
        for c in VECTORS["semver"]["valid"]:
            with self.subTest(value=c["value"]):
                self.assertEqual(versimo.is_semver(c["value"]), c["valid"])

    def test_posthog(self):
        for c in VECTORS["posthog"]:
            with self.subTest(c["name"]):
                self.assertEqual(rollout_from_flag(c["flag"]), c["rollout"])

    def test_runtime_validation(self):
        for c in VECTORS["runtimeValidation"]:
            with self.subTest(c["name"]):
                r = versimo.validate_runtime_file(c["file"])
                self.assertEqual(r.ok, c["ok"])
                self.assertEqual([e.split(" ")[0] for e in r.errors], c["errors"])

    def test_runtime_build(self):
        for c in VECTORS["runtimeBuild"]:
            with self.subTest(c["name"]):
                built = versimo.build_runtime_file(c["app"], c["modules"])
                self.assertEqual(built, c["expected"])
                self.assertEqual(list(built), list(c["expected"]))

    def test_registry_validation(self):
        for c in VECTORS["registryValidation"]:
            with self.subTest(c["name"]):
                r = versimo.validate_registry(c["registry"])
                self.assertEqual(r.ok, c["ok"])
                self.assertEqual([e.split(" ")[0] for e in r.errors], c["errors"])

    def test_registry_route(self):
        for c in VECTORS["registryRoute"]:
            with self.subTest(c["name"]):
                got = versimo.match_route(c["registry"], c["path"])
                e = c["expected"]
                if e is None:
                    self.assertIsNone(got)
                else:
                    self.assertEqual((got.holder, got.params), (e["holder"], e["params"]))

    def test_registry_resolve(self):
        for c in VECTORS["registryResolve"]:
            with self.subTest(c["name"]):
                got = versimo.resolve_registry(c["registry"], c["modules"], c["userId"], c["available"])
                want = c["expected"]
                self.assertEqual(len(got), len(want))
                for g, e in zip(got, want):
                    self.assertEqual(
                        {
                            "holder": g.holder,
                            "module": g.module,
                            "version": g.version,
                            "channel": g.channel,
                            "reason": g.reason,
                            "props": g.props,
                        },
                        e,
                    )

    def test_registry_example_loads(self):
        example = json.loads((Path(__file__).resolve().parents[3] / "schema" / "examples" / "registry.json").read_text("utf-8"))
        self.assertTrue(versimo.validate_registry(example).ok)
        self.assertEqual(versimo.match_route(example, "/orders/7").params, {"id": "7"})

    def test_runtime_scenarios(self):
        for c in VECTORS["runtime"]:
            with self.subTest(c["name"]):
                clock = [0]
                sent = []
                saved = [c["saved"]]
                responses = c["responses"]

                def source(etag):
                    sent.append(etag)
                    r = responses[min(len(sent) - 1, len(responses) - 1)]
                    if r["status"] == "error":
                        raise OSError("offline")
                    if r["status"] == "unchanged":
                        return ("unchanged", None, None)
                    return ("changed", r["file"], r["etag"])

                class Store:
                    def read(self):
                        return saved[0]

                    def write(self, value):
                        saved[0] = value

                rt = versimo.create_runtime(
                    source,
                    storage=Store(),
                    defaults=c["defaults"],
                    refresh_ms=c["refreshMs"],
                    jitter_ms=c["jitterMs"],
                    random=lambda: c["random"],
                    now=lambda: clock[0],
                    background=False,
                )
                for step in c["steps"]:
                    clock[0] = step["at"]
                    version = rt.version(step["module"], step["userId"])
                    rt.refresh()
                    st = rt.state()
                    got = {
                        "version": version,
                        "origin": st.origin,
                        "revision": st.revision,
                        "etag": st.etag,
                        "fetches": st.fetches,
                        "nextRefreshAt": st.next_refresh_at,
                        "sent": list(sent),
                        "savedEtag": None if saved[0] is None else json.loads(saved[0]).get("etag"),
                    }
                    self.assertEqual(got, step["expected"], f"at {step['at']}")

    def test_release_plan(self):
        for c in VECTORS["releasePlan"]:
            with self.subTest(c["name"]):
                before = json.dumps(c["input"], sort_keys=True)
                kwargs = {"now": c["now"], "by": c.get("by")}
                if "error" in c:
                    with self.assertRaises(versimo.VersimoError) as ctx:
                        versimo.plan_release(c["input"], **kwargs)
                    self.assertEqual(ctx.exception.code, c["error"])
                else:
                    self.assertEqual(versimo.plan_release(c["input"], **kwargs), c["expected"])
                    self.assertEqual(json.dumps(c["input"], sort_keys=True), before, "input was changed")


if __name__ == "__main__":
    unittest.main()
