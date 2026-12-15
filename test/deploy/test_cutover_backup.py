import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy" / "fork"))
import cutover  # noqa: E402


class ProtectedVmFiles(unittest.TestCase):
    def test_keeps_identity_and_drops_regenerable_binaries_and_sockets(self):
        with tempfile.TemporaryDirectory() as tmp:
            vmroot = Path(tmp)
            keep = [
                "vm-a/codex-credentials.json",
                "vm-a/machine-id",
                "vm-a/kvm/fingerprint/pc_identity.json",
                "vm-a/cli-home/.claude/settings.json",
                "vm-a/cli-home/.claude/kin-seed.json",
                "vm-a/cli-home/.claude/claude.setting",
                "vm-a/run/codex-installation-id",
                "vm-a/run/kernel.json",
            ]
            drop = [
                "vm-a/cli-home/.kin/cli-node",
                "vm-a/cli-home/.kin/cc-node",
                "vm-a/cli-home/.kin/kin-kernel",
                "vm-a/cli-home/.kin/kin-kernel.bin",
                "vm-a/cli-home/.kin/glibc239/ld-linux.so",
                "vm-a/cli-home/.kin/crag-v2/crag-v2",
                "vm-a/run/worker.sock",
                "vm-a/run/codex-kernel.sock",
            ]
            for rel in keep + drop:
                target = vmroot / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("x")
            selected = {p.relative_to(vmroot).as_posix() for p in cutover.protected_vm_files(vmroot)}
            self.assertEqual(selected, set(keep), f"unexpected selection: {sorted(selected)}")


class CutoverVerification(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.before = {
            "control": {"Id": "old-control", "Name": "/vm2api", "Image": "sha256:old",
                        "Mounts": [], "Config": {"Labels": {"org.opencontainers.image.revision": "old-revision"},
                                                 "Env": ["BASE=1", "EXTRA=production"], "Image": "old-image"}},
            "slots": {}, "files": {}, "database": {"protected": {}}, "observed_at_ms": 1_000,
        }
        self.live = {
            **self.before["control"], "Id": "new-control", "Image": "sha256:new",
            "Config": {"Labels": {"org.opencontainers.image.revision": "new-revision"},
                       "Env": ["BASE=1", "EXTRA=production"]},
        }
        self.image = {"Id": "sha256:new", "Config": {"Env": ["BASE=1"]}}
        self.cutover = cutover.Cutover.__new__(cutover.Cutover)
        self.cutover.root = self.root
        self.cutover.control = self.before["control"]
        self.cutover.port = "8787"
        self.cutover.image = "registry.example/vm2api@sha256:manifest"
        self.cutover.browser_image = None
        self.cutover.postgres = None
        self.cutover.revision = "new-revision"
        self.running_slot = {
            **dict.fromkeys(("protected_hash", "account_identity_hash", "container_id",
                             "started_at", "image_id", "container_mounts_hash")),
            "status": "running", "schedulable": True, "healthy": True, "inflight": 0, "queue_depth": 0,
            "schedule_config_hash": "schedule-config", "schedule_state": "on",
            "restriction_reason": None, "restriction_until": None, "unschedulable_reason": None,
        }
        cutover.save(self.root / "before.json", self.before)
        cutover.save(self.root / "database.json", self.before["database"])
        cutover.save(self.root / "manifest.json", {"database_quick_check": "ok", "payload": {}})
        cutover.save(self.root / "compose-environment.json", {"EXTRA": "production"})

    def test_health_waits_for_hosted_panel_before_kernel_warmup(self):
        self.cutover.api = Mock(side_effect=[
            {"status": "ok"}, ConnectionError("panel starting"),
            {"status": "ok"}, {"items": [], "actions": ["warm"]},
        ])
        with patch.object(cutover.time, "sleep") as sleep, patch.object(cutover.time, "monotonic", side_effect=[0, 1, 2, 121]):
            self.cutover.wait_health()
        self.assertEqual(self.cutover.api.call_args_list, [
            call("/health", timeout=5), call("/api/panel/vms/fleet-status", timeout=5),
        ] * 2)
        sleep.assert_called_once_with(1)

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses the production GNU tar restore options")
    def test_payload_rollback_restores_factory_spec_and_store_without_touching_other_state(self):
        host = self.root / "old install"
        host.mkdir()
        self.cutover.control["Mounts"] = [{"Type": "bind", "Destination": "/opt/vm2api", "Source": str(host)}]
        paths = self.cutover.payload_paths()
        paths["spec"].parent.mkdir(parents=True)
        paths["spec"].write_text("old protocol")
        paths["crag"].mkdir(parents=True)
        (paths["crag"] / "manifest").write_text("old factory")
        versions = paths["store-crag"] / "versions"
        versions.mkdir(parents=True)
        (versions / "6.0.5").mkdir()
        (paths["store-crag"] / "current").symlink_to("versions/6.0.5")
        routing = paths["spec"].with_name("routing.json")
        routing.write_text("operator configuration")
        exists = self.cutover.backup_payload(self.root)
        manifest = {"payload": exists, "sha256": {p.name: cutover.file_hash(p) for p in self.root.glob("payload-*.tar.gz")}}
        paths["spec"].write_text("new protocol")
        (paths["crag"] / "manifest").write_text("new factory")
        (paths["crag"] / "current-amd64.json").write_text("new pointer")
        (paths["store-crag"] / "current").unlink()
        (paths["store-crag"] / "current").symlink_to("versions/6.0.7")
        paths["store-claude"].mkdir()
        check, restore, verify = self.cutover.payload_rollback_commands(self.root, manifest)
        for commands in [check, restore, verify]:
            subprocess.run(["sh", "-ec", "\n".join(commands)], capture_output=True, check=True)
        self.assertEqual(paths["spec"].read_text(), "old protocol")
        self.assertEqual((paths["crag"] / "manifest").read_text(), "old factory")
        self.assertFalse((paths["crag"] / "current-amd64.json").exists())
        self.assertEqual(str((paths["store-crag"] / "current").readlink()), "versions/6.0.5")
        self.assertFalse(paths["store-claude"].exists())
        self.assertEqual(routing.read_text(), "operator configuration")

        # A previous image may republish identical protocol bytes with a fresh timestamp.
        paths["spec"].touch()
        subprocess.run(["sh", "-ec", "\n".join(verify)], capture_output=True, check=True)
        (self.root / "payload-spec.tar.gz").write_bytes(b"truncated archive")
        with self.assertRaises(subprocess.CalledProcessError):
            subprocess.run(["sh", "-ec", "\n".join(check)], capture_output=True, check=True)


    def test_browser_upgrade_changes_only_the_explicit_browser_reference(self):
        c = self.cutover
        c.browser_image = "registry.example/browser@sha256:new"
        c.compose_prefix = Mock(return_value=["docker", "compose"])
        c.compose_env = Mock(return_value={})
        old = {"services": {"vm2api": {"image": "old", "environment": {"EXTRA": "production", "VM2API_BROWSER_IMAGE": "old-browser"}}}}
        new = {"services": {"vm2api": {"image": c.image, "pull_policy": "never", "environment": {"EXTRA": "production", "VM2API_BROWSER_IMAGE": c.browser_image}}}}
        c.write_candidate(self.root)
        self.assertIn(c.browser_image, c.candidate_file(self.root).read_text())
        with patch.object(cutover, "output", side_effect=[json.dumps(old), json.dumps(new)]):
            self.assertEqual(c.validate_compose(self.root), new["services"]["vm2api"]["environment"])
        new["services"]["vm2api"]["environment"]["EXTRA"] = "modified"
        with patch.object(cutover, "output", side_effect=[json.dumps(old), json.dumps(new)]), \
             self.assertRaisesRegex(RuntimeError, "changes more than the image"):
            c.validate_compose(self.root)

    def test_browser_upgrade_requires_matching_revision_architecture_and_fingerprint(self):
        c = self.cutover
        c.browser_image = "registry.example/browser@sha256:new"
        control = {"Os": "linux", "Architecture": "amd64", "Config": {"Labels": {"org.opencontainers.image.revision": c.revision}}}
        browser = {"Os": "linux", "Architecture": "amd64", "Config": {"Labels": {"org.opencontainers.image.revision": c.revision, "io.vm2api.browser.fingerprint": "chromix-2"}}}
        with patch.object(cutover, "output", side_effect=[json.dumps([control]), json.dumps([browser])]):
            self.assertEqual(c.ensure_image(), control)
        for bad in [
            {**browser, "Architecture": "arm64"},
            {**browser, "Config": {"Labels": {"org.opencontainers.image.revision": "old"}}},
            {**browser, "Config": {"Labels": {"org.opencontainers.image.revision": c.revision}}},
        ]:
            with patch.object(cutover, "output", side_effect=[json.dumps([control]), json.dumps([bad])]), self.assertRaises(RuntimeError):
                c.ensure_image()

    def test_snapshot_refreshes_control_without_replacing_the_rollback_baseline(self):
        self.cutover.api = Mock(return_value=[])
        self.cutover.compose_files = []
        self.cutover.vmroot = self.root / "vms"
        self.cutover.mounts = {"/opt/vm2api/src/config": self.root / "config", "/opt/vm2api/data": self.root}
        (self.root / ".env").write_text("EXTRA=production\n")
        (self.root / "kin.db").touch()
        rolled_back = {**self.before["control"], "Id": "rollback-control"}
        with patch.object(cutover, "inspect_container", side_effect=[self.live, rolled_back]) as inspect, \
             patch.object(cutover, "db_state", return_value=self.before["database"]):
            self.assertEqual(self.cutover.snapshot()["control"], self.live)
            self.assertEqual(self.cutover.snapshot()["control"], rolled_back)
        self.assertEqual(inspect.call_args_list, [unittest.mock.call("vm2api"), unittest.mock.call("vm2api")])
        self.assertIs(self.cutover.control, self.before["control"])

    def verify(self, live, reference="registry.example/vm2api@sha256:manifest", *, slots=None, rollback=False):
        snapshot = {**self.before, "control": live}
        if slots is not None:
            snapshot["slots"] = slots
        self.cutover.snapshot = Mock(return_value=snapshot)
        with patch.object(cutover, "output", return_value=json.dumps([self.image])), \
             patch.object(cutover.urllib.request, "urlopen") as urlopen:
            response = urlopen.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = b"<!doctype html><html></html>"
            return self.cutover.verify(self.root, self.before, reference, "new-revision", rollback=rollback)

    def test_rollback_compares_the_entire_previous_container_environment(self):
        cutover.save(self.root / "compose-environment.json", {"VM2API_BROWSER_IMAGE": "candidate"})
        self.assertTrue(self.verify(self.live, rollback=True)["passed"])
        changed = {**self.live, "Config": {**self.live["Config"], "Env": ["BASE=1", "EXTRA=changed"]}}
        with self.assertRaisesRegex(RuntimeError, "Effective container environment"):
            self.verify(changed, rollback=True)

    def test_verify_resolves_digest_tag_and_id_to_the_expected_image(self):
        for reference in ("registry.example/vm2api@sha256:manifest", "local/vm2api:fork-revision", "sha256:new"):
            with self.subTest(reference=reference):
                result = self.verify(self.live, reference)
                self.assertTrue(result["passed"])
                self.assertEqual(result["image_id"], "sha256:new")

    def test_verify_checks_running_kernels_and_preserves_paused_slot_state(self):
        running = self.running_slot
        paused = {**running, "status": "paused", "schedulable": False, "schedule_state": "off"}
        self.before["slots"] = {"running": running, "paused": paused}

        after = {"running": running, "paused": {**paused, "healthy": False}}
        result = self.verify(self.live, slots=after)
        self.assertTrue(result["passed"])
        self.assertEqual(result["healthy"], 1)
        self.assertEqual(result["healthy_required_kernels"], result["required_kernels"])

        with self.assertRaisesRegex(RuntimeError, "Not all (required )?kernels healthy"):
            self.verify(self.live, slots={**after, "running": {**running, "healthy": False}})
        with self.assertRaisesRegex(RuntimeError, "Protected slot field changed.*:status"):
            self.verify(self.live, slots={**after, "paused": {**paused, "status": "running"}})

    def test_verify_allows_only_live_quota_changes_on_running_schedulable_slots(self):
        running = self.running_slot
        quota_limited = {**running, "schedule_state": "restricted",
                         "restriction_reason": "quota_5h_header", "restriction_until": 2_000}
        weekly = {**quota_limited, "restriction_reason": "quota_7d_header"}
        cooldown = {**weekly, "restriction_reason": "node_cooldown:quota_exhausted"}
        for old, new in [(running, quota_limited), (weekly, running), (quota_limited, weekly), (cooldown, weekly)]:
            with self.subTest(old=old["restriction_reason"], new=new["restriction_reason"]):
                self.before["slots"] = {"vm": old}
                self.assertTrue(self.verify(self.live, slots={"vm": new})["passed"])
        self.before["slots"] = {"vm": running}
        for overrides, field in [
            ({"restriction_until": None}, "schedule_state"),
            ({"restriction_until": 900}, "schedule_state"),
            ({"restriction_reason": "kernel_faulted"}, "schedule_state"),
            ({"schedule_state": "off"}, "schedule_state"),
            ({"schedule_config_hash": "changed"}, "schedule_config_hash"),
            ({"unschedulable_reason": "no_credential"}, "unschedulable_reason"),
            ({"schedulable": False}, "schedulable"),
        ]:
            with self.subTest(overrides=overrides), self.assertRaisesRegex(RuntimeError, "Protected slot field changed.*:" + field):
                self.verify(self.live, slots={"vm": {**quota_limited, **overrides}})
        self.before["slots"] = {"vm": {**running, "schedulable": False}}
        with self.assertRaisesRegex(RuntimeError, "Protected slot field changed.*:schedule_state"):
            self.verify(self.live, slots={"vm": {**quota_limited, "schedulable": False}})

    def test_verify_still_compares_display_state_for_legacy_backups(self):
        old = {k: v for k, v in self.running_slot.items()
               if k not in ("schedule_config_hash", "restriction_reason", "restriction_until", "unschedulable_reason")}
        self.before["slots"] = {"vm": old}
        self.assertTrue(self.verify(self.live, slots={"vm": self.running_slot})["passed"])
        with self.assertRaisesRegex(RuntimeError, "Protected slot field changed.*:schedule_state"):
            self.verify(self.live, slots={"vm": {**self.running_slot, "schedule_state": "restricted",
                                                "restriction_reason": "quota_5h_header", "restriction_until": 2_000}})

    def test_schedule_config_preserves_operator_changes_holds_and_credentials(self):
        proxy_hold = {"reason": "proxy_cooldown", "detail": {"tag": "proxy"}, "at": "old"}
        record = {"schedulable": False, "schedule_hold": proxy_hold}
        fingerprint = cutover.slot_schedule_config_hash(record)
        self.assertEqual(fingerprint, cutover.slot_schedule_config_hash(
            {**record, "schedule_hold": {**proxy_hold, "at": "refreshed"}}))
        for change in [
            {"schedule_hold": None},
            {"schedule_hold": {**proxy_hold, "detail": {"tag": "other"}}},
            {"schedule_hold": {**proxy_hold, "reason": "maintenance"}},
            {"schedule_off": True, "schedule_off_reason": "disabled"},
            {"schedule_operator_revision": 1},
            {"test_schedule_hold": {"reason": "test_auto_pause"}},
            {"unschedulable": {"reason": "oauth_revoked"}},
            {"schedule_disabled_reason": "legacy"},
        ]:
            with self.subTest(change=change):
                self.assertNotEqual(fingerprint, cutover.slot_schedule_config_hash({**record, **change}))

    def test_verify_still_rejects_wrong_images_revisions_mounts_and_environment(self):
        cases = [
            ({**self.live, "Image": "sha256:other"}, "Wrong running image"),
            ({**self.live, "Config": {**self.live["Config"], "Labels": {"org.opencontainers.image.revision": "wrong"}}}, "Wrong running revision"),
            ({**self.live, "Mounts": [{"Type": "bind", "Source": "/other", "Destination": "/data", "RW": True}]}, "Control mounts changed"),
            ({**self.live, "Config": {**self.live["Config"], "Env": ["BASE=1"]}}, "Effective container environment"),
        ]
        for live, error in cases:
            with self.subTest(error=error), self.assertRaisesRegex(RuntimeError, error):
                self.verify(live)

    def test_deploy_persists_compose_environment_before_replacement(self):
        c = self.cutover
        c.ensure_image = Mock(return_value={**self.image, "Config": {**self.image["Config"], "Labels": {"org.opencontainers.image.revision": c.revision}}})
        c.validate_compose = Mock(return_value={"EXTRA": "production"})
        c.compose_prefix = Mock(return_value=["docker", "compose"])
        c.compose_env = Mock(return_value={})
        c.hold_and_drain = Mock()
        c.wait_idle = Mock(return_value=True)
        c.snapshot = Mock(return_value=self.before)
        c.wait_health = Mock()
        c.warm_kernels = Mock()
        c.resume = Mock(return_value={"ok": True})
        c.verify = Mock(return_value={"passed": True})
        cutover.save(self.root / "compose-environment.json", {})
        with patch.object(cutover, "inspect_container", return_value=self.before["control"]), \
             patch.object(cutover.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
            def replace(*args, **kwargs):
                if args[0][:2] == ["sh", "-ec"]:
                    return SimpleNamespace(returncode=0)
                self.assertEqual(json.loads((self.root / "compose-environment.json").read_text()), {"EXTRA": "production"})
                rollback = self.root / "rollback.sh"
                self.assertEqual(rollback.stat().st_mode & 0o777, 0o700)
                self.assertIn("export VM2API_FORK_IMAGE=old-image", rollback.read_text())
                return SimpleNamespace(returncode=0)
            run.side_effect = replace
            c.deploy(self.root)
        self.assertTrue(json.loads((self.root / "deployment.json").read_text())["deployed"])
        c.verify.assert_called_once_with(self.root, self.before, c.image, c.revision)

    def test_warm_kernels_uses_controller_only_for_previously_running_slots(self):
        self.cutover.api = Mock(side_effect=[{"actions": ["warm"]},
                                            {"action": "warm", "ok_count": 1, "failed_count": 0},
                                            {"action": "warm", "ok_count": 1, "failed_count": 0}])
        before = {"slots": {"vm-a": {"status": "running"}, "vm-stopped": {"status": "stopped"},
                            "vm-b": {"status": "running"}}}
        with patch.object(cutover.subprocess, "run") as run:
            self.cutover.warm_kernels(self.root, before)
        run.assert_not_called()
        self.assertEqual([call.args[0] for call in self.cutover.api.call_args_list],
                         ["/api/panel/vms/fleet-status", "/api/panel/vms/fleet-update", "/api/panel/vms/fleet-update"])
        self.assertEqual([call.kwargs["body"] for call in self.cutover.api.call_args_list[1:]],
                         [{"action": "warm", "ids": [vid], "concurrency": 1} for vid in ("vm-a", "vm-b")])
        self.assertEqual(json.loads((self.root / "warm.json").read_text()), {"started": ["vm-a", "vm-b"]})

    def test_warm_kernel_api_failure_aborts_without_claiming_the_slot_warmed(self):
        self.cutover.api = Mock(side_effect=[{"actions": ["warm"]},
                                            {"action": "warm", "ok_count": 0, "failed_count": 1}])
        with self.assertRaisesRegex(RuntimeError, "Controller kernel warm-up failed"):
            self.cutover.warm_kernels(self.root, {"slots": {"vm-a": {"status": "running"}}})
        self.assertFalse((self.root / "warm.json").exists())

    def test_warm_preserves_a_healthy_previously_unschedulable_credentialless_slot(self):
        report = {"action": "warm", "ok_count": 1, "failed_count": 0, "skipped_count": 1,
                  "items": [{"id": "vm-a", "ok": True, "skipped": True, "skip_reason": "no_credential"}]}
        health = {"status": 200, "healthy": True, "process_up": True}
        self.cutover.api = Mock(side_effect=[{"actions": ["warm"]}, report, {"kernel": {"rust_health": health}}])
        before = {"slots": {"vm-a": {"status": "running", "schedulable": False, "healthy": True}}}
        self.cutover.warm_kernels(self.root, before)
        self.assertFalse((self.root / "warm.json").exists())
        self.assertEqual(json.loads((self.root / "warm-skipped.json").read_text()), {"vm-a": "no_credential"})
        self.assertEqual(self.cutover.api.call_args.args[0], "/api/panel/vms/vm-a")

    def test_warm_still_rejects_new_or_unhealthy_credentialless_skips(self):
        for schedulable, was_healthy, health, reason in [
            (True, True, {"status": 200, "healthy": True, "process_up": True}, "no_credential"),
            (False, False, {"status": 200, "healthy": True, "process_up": True}, "no_credential"),
            (False, True, {"status": 200, "healthy": False, "process_up": True}, "no_credential"),
            (False, True, {"status": 200, "healthy": True, "process_up": False}, "no_credential"),
            (False, True, {"status": 503, "healthy": True, "process_up": True}, "no_credential"),
            (False, True, {"status": 200, "healthy": True, "process_up": True}, "eager_start_off"),
        ]:
            with self.subTest(schedulable=schedulable, was_healthy=was_healthy, health=health, reason=reason):
                report = {"action": "warm", "ok_count": 1, "failed_count": 0, "skipped_count": 1,
                          "items": [{"id": "vm-a", "ok": True, "skipped": True, "skip_reason": reason}]}
                self.cutover.api = Mock(side_effect=[{"actions": ["warm"]}, report,
                                                    {"kernel": {"rust_health": health}}])
                before = {"slots": {"vm-a": {"status": "running", "schedulable": schedulable,
                                             "healthy": was_healthy}}}
                with self.assertRaisesRegex(RuntimeError, "Controller kernel warm-up failed"):
                    self.cutover.warm_kernels(self.root, before)

    def test_warm_kernel_rollback_supports_images_without_the_warm_action(self):
        self.cutover.api = Mock(return_value={"items": []})
        with patch.object(cutover.subprocess, "run",
                          return_value=SimpleNamespace(returncode=0, stdout="", stderr="")) as run:
            self.cutover.warm_kernels(self.root, {"slots": {"vm-a": {"status": "running"}}})
        self.assertEqual(run.call_args.args[0][:5], ["docker", "exec", "-i", "vm2api", "node"])
        self.assertIn('"vm-a"', run.call_args.kwargs["input"])
        self.assertEqual(len(self.cutover.api.call_args_list), 1)

    def test_resolve_compose_files_skips_pruned_backup_candidates_but_requires_base_and_tail(self):
        base = self.root / "docker-compose.yml"
        fork = self.root / "compose.fork.yml"
        pruned = self.root / "backups/cutover-20261130T040415Z/compose.candidate.yml"
        tail = self.root / "backups/cutover-20261201T042050Z/compose.candidate.yml"
        base.write_text("services: {}\n")
        fork.write_text("services: {}\n")
        tail.parent.mkdir(parents=True)
        tail.write_text("services: {}\n")
        resolved = cutover.resolve_compose_files([str(base), str(fork), str(pruned), str(tail)], self.root)
        self.assertEqual(resolved, [str(base), str(fork), str(tail)])

        self.cutover.labels = {"com.docker.compose.project": "vm2api"}
        self.cutover.compose_files = resolved
        self.assertEqual(
            self.cutover.candidate_compose_prefix(),
            ["docker", "compose", "-p", "vm2api", "-f", str(base), "-f", str(fork)],
        )

        with self.assertRaisesRegex(RuntimeError, "Compose chain file missing"):
            cutover.resolve_compose_files([str(base), str(self.root / "missing.yml"), str(tail)], self.root)
        tail.unlink()
        with self.assertRaisesRegex(RuntimeError, "Compose chain file missing"):
            cutover.resolve_compose_files([str(base), str(fork), str(tail)], self.root)

    def test_write_candidate_inherits_active_browser_image_when_not_overridden(self):
        self.cutover.browser_image = None
        self.cutover.control = {
            **self.before["control"],
            "Config": {
                **self.before["control"]["Config"],
                "Env": ["BASE=1", "VM2API_BROWSER_IMAGE=ghcr.io/yygqzzk/vm2api-slot-browser@sha256:active"],
            },
        }
        candidate = self.cutover.write_candidate(self.root)
        self.assertIn("ghcr.io/yygqzzk/vm2api-slot-browser@sha256:active", candidate.read_text())

    def test_verify_allows_two_state_quota_restricted_slot_projecting_schedule_state_on(self):
        before_slot = {
            **self.running_slot,
            "schedule_state": "restricted",
            "restriction_reason": "node_cooldown:quota_exhausted",
            "restriction_until": 9_999_999,
        }
        after_slot = {
            **before_slot,
            "schedule_state": "on",
        }
        self.before["slots"] = {"vm-q": before_slot}
        report = self.verify(self.live, slots={"vm-q": after_slot})
        self.assertEqual(report["quota_state_changes"], 1)

        bad_slot = {**before_slot, "schedule_state": "unschedulable"}
        with self.assertRaisesRegex(RuntimeError, "schedule_state"):
            self.verify(self.live, slots={"vm-q": bad_slot})


if __name__ == "__main__":
    unittest.main()
