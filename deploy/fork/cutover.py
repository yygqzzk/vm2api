#!/usr/bin/env python3
"""vm2api fork cutover: backup -> hold/drain -> swap control plane -> verify/rollback.

Runs on the production host as root. The image reference must be immutable
(registry digest or a local tag already loaded from the tested CI artifact).
Only the control-plane container is replaced; slot containers, credentials,
fingerprints, routing and the business database are preserved.

  python3 deploy/fork/cutover.py preflight --release <SHA>   # pull + compose check, no changes
  python3 deploy/fork/cutover.py backup    --release <SHA>
  python3 deploy/fork/cutover.py deploy    --release <SHA>
  python3 deploy/fork/cutover.py verify    --release <SHA>

--release resolves <repo>:fork-<SHA> and pulls it when missing; --image/--revision
accept any explicit reference instead.
"""

import argparse
import gzip
import hashlib
import json
import os
import shlex
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PROTECTED_COLUMNS = {
    "users": ["id", "email", "username", "password_hash", "role", "concurrency", "status", "created_at", "deleted_at", "vm_create_quota"],
    "api_keys": ["id", "name", "key", "key_hash", "key_secret", "status", "max_concurrency", "rpm", "expires_at", "user_id", "group_id", "allowed_vms", "vm_pool_id", "ip_whitelist", "ip_blacklist", "deleted_at"],
    "accounts": ["id", "vm_id", "email", "name", "platform", "type", "proxy_id", "created_at", "deleted_at"],
}
# Regenerable from the image/payload: slot CLI binaries and runtime scratch.
# Everything else under vms/ (credentials, fingerprints, settings, machine-id,
# kvm identity) is irreplaceable and always archived.
REGENERABLE_VM_PATHS = (
    "cli-home/.kin/cli-node",
    "cli-home/.kin/cc-node",
    "cli-home/.kin/kin-kernel",
    "cli-home/.kin/kin-kernel.bin",
    "cli-home/.kin/glibc239",
    "cli-home/.kin/crag-v2",
)
HOLD_REASON_PREFIX = "fork-cutover-"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def output(args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs)


def inspect_container(name):
    return json.loads(output(["docker", "inspect", name]))[0]


def inspect_container_optional(name):
    result = subprocess.run(["docker", "inspect", name], capture_output=True, text=True)
    if result.returncode != 0:
        return None
    items = json.loads(result.stdout)
    return items[0] if items else None


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def slot_schedule_config_hash(record):
    fields = ("schedulable", "schedule_manual", "schedule_disabled_reason", "schedule_disabled_detail",
              "schedule_off", "schedule_off_reason", "schedule_operator_revision", "schedule_hold",
              "test_schedule_hold", "unschedulable")
    state = {field: record.get(field) for field in fields}
    hold = state["schedule_hold"]
    if hold and hold.get("reason") == "proxy_cooldown":
        # Reapplying the same proxy hold can refresh its timestamp.
        state["schedule_hold"] = {key: value for key, value in hold.items() if key != "at"}
    return digest(state)


QUOTA_RESTRICTIONS = ("quota_5h_header", "quota_7d_header", "node_cooldown:quota_exhausted")


def can_vary_with_quota(slot, observed_at_ms):
    if slot["status"] != "running" or slot["schedulable"] is not True:
        return False
    until = slot["restriction_until"]
    active_quota = slot["restriction_reason"] in QUOTA_RESTRICTIONS and isinstance(until, (int, float)) and until > observed_at_ms
    if slot["schedule_state"] == "on":
        return slot["restriction_reason"] is None or active_quota
    return slot["schedule_state"] == "restricted" and active_quota


def file_hash(file):
    h = hashlib.sha256()
    with open(file, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def save(file, value):
    file.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    file.chmod(0o600)


def is_backup_candidate(path, root):
    p = Path(path)
    backups = (Path(root) / "backups").resolve()
    try:
        rel = p.resolve().relative_to(backups)
    except ValueError:
        return False
    return len(rel.parts) == 2 and rel.parts[0].startswith("cutover-") and rel.parts[1] == "compose.candidate.yml"


def resolve_compose_files(raw_files, root):
    files = [f for f in raw_files if f]
    require(bool(files), "Compose chain file missing")
    last = files[-1]
    resolved = []
    for f in files:
        if Path(f).is_file():
            resolved.append(f)
            continue
        if f != last and is_backup_candidate(f, root):
            continue
        require(False, "Compose chain file missing")
    return resolved


class Cutover:
    def __init__(self, args):
        self.root = Path(args.root)
        self.repo = args.repo
        self.image = args.image
        self.browser_image = args.browser_image
        self.revision = args.revision
        self.keep = args.keep_backups
        self.drain_timeout = args.drain_timeout
        self.control = inspect_container(args.container)
        self.mounts = {m["Destination"]: Path(m["Source"]) for m in self.control["Mounts"] if m["Type"] == "bind"}
        self.vmroot = self.mounts["/opt/vm2api/vms"]
        self.labels = self.control["Config"]["Labels"]
        self.compose_files = resolve_compose_files(
            self.labels["com.docker.compose.project.config_files"].split(","), self.root
        )
        env = dict(item.split("=", 1) for item in self.control["Config"]["Env"] if "=" in item)
        self.api_key = env.get("VM2API_API_KEY") or env.get("KIN_API_KEY") or ""
        require(bool(self.api_key), "Current API credential missing")
        self.port = env.get("PORT", "8787")
        self.postgres = self.find_postgres(env)

    def find_postgres(self, env):
        driver = (env.get("VM2API_DB_DRIVER") or env.get("DB_DRIVER") or "auto").strip().lower()
        host = env.get("VM2API_PG_HOST") or env.get("DATABASE_HOST") or env.get("PGHOST")
        url = env.get("VM2API_DATABASE_URL") or env.get("DATABASE_URL")
        if driver == "sqlite" or (driver == "auto" and not host and not url):
            return None
        port = env.get("VM2API_PG_PORT") or env.get("DATABASE_PORT") or env.get("PGPORT") or "5432"
        require(not url and host, "Cutover requires a host for the Compose PostgreSQL service")
        project = self.labels["com.docker.compose.project"]
        containers = output(["docker", "ps", "--filter", f"label=com.docker.compose.project={project}",
                             "--filter", "label=com.docker.compose.service=postgres", "-q"]).splitlines()
        require(len(containers) == 1, "Expected one running Compose PostgreSQL service")
        pg = inspect_container(containers[0])
        app_networks = self.control["NetworkSettings"]["Networks"]
        pg_networks = pg["NetworkSettings"]["Networks"]
        addresses = set()
        for network in app_networks.keys() & pg_networks.keys():
            spec = pg_networks[network]
            addresses.update(spec.get("Aliases") or [])
            addresses.update(spec.get("DNSNames") or [])
            addresses.update((spec.get("IPAddress"), pg["Name"].lstrip("/")))
        bridge_match = host in addresses and port == "5432"
        loopback = {"127.0.0.1", "::1"}
        loopback_hosts = loopback if host == "localhost" else loopback & {host}
        published = (pg["NetworkSettings"].get("Ports") or {}).get("5432/tcp") or []
        host_match = self.control["HostConfig"]["NetworkMode"] == "host" and any(
            item["HostPort"] == port and item["HostIp"] in loopback_hosts for item in published
        )
        require(bridge_match or host_match, "The configured database host does not match the Compose PostgreSQL service")
        user = env.get("VM2API_PG_USER") or env.get("DATABASE_USER") or env.get("PGUSER") or "vm2api"
        database = env.get("VM2API_PG_DATABASE") or env.get("DATABASE_DBNAME") or env.get("PGDATABASE") or "vm2api"
        return (containers[0], user, database)

    def pg_rows(self, query):
        container, user, database = self.postgres
        sql = "SELECT COALESCE(json_agg(row_to_json(q)), '[]') FROM (" + query + ") AS q"
        serialized = output(["docker", "exec", "-i", container, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
                             "-U", user, "-d", database], input="BEGIN READ ONLY;\n" + sql + ";\nCOMMIT;\n")
        return [list(row.values()) for row in json.loads(serialized)]

    def database_state(self):
        if self.postgres:
            return db_state(self.pg_rows)
        dbfile = self.mounts["/opt/vm2api/data"] / "kin.db"
        with sqlite3.connect(dbfile.as_uri() + "?mode=ro", uri=True) as db:
            return db_state(lambda query: db.execute(query).fetchall())

    # ---------- live state ----------

    def api(self, route, body=None, timeout=20):
        headers = {"Authorization": "Bearer " + self.api_key}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{route}", headers=headers, data=data)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.load(response)
        return payload.get("data", payload)

    def ensure_image(self):
        """Pull the exact reference when it is not on the host; return its inspect record."""
        try:
            image = json.loads(output(["docker", "image", "inspect", self.image]))[0]
        except subprocess.CalledProcessError:
            subprocess.run(["docker", "pull", self.image], check=True)
            image = self._inspect_after_pull()
        require(image["Config"]["Labels"].get("org.opencontainers.image.revision") == self.revision,
                "Image revision label does not match --revision")
        require(image["Os"] == "linux" and image["Architecture"] == "amd64", "Image is not linux/amd64")
        if self.browser_image:
            try:
                browser = json.loads(output(["docker", "image", "inspect", self.browser_image]))[0]
            except subprocess.CalledProcessError:
                subprocess.run(["docker", "pull", self.browser_image], check=True)
                browser = json.loads(output(["docker", "image", "inspect", self.browser_image]))[0]
            labels = browser["Config"].get("Labels") or {}
            require(labels.get("org.opencontainers.image.revision") == self.revision, "Browser revision mismatch")
            require(labels.get("io.vm2api.browser.fingerprint") == "chromix-2", "Browser fingerprint image required")
            require(browser["Os"] == "linux" and browser["Architecture"] == "amd64", "Browser is not linux/amd64")
        return image

    def _inspect_after_pull(self):
        """containerd image store publishes the tag shortly after pull returns."""
        for _ in range(15):
            try:
                return json.loads(output(["docker", "image", "inspect", self.image]))[0]
            except subprocess.CalledProcessError:
                time.sleep(1)
        raise RuntimeError("Pulled image is not visible to the Docker daemon")

    def install(self):
        install_cutover(self.root, self.repo)

    def preflight(self):
        image = self.ensure_image()
        before = self.snapshot()
        folder = Path(tempfile.mkdtemp(prefix="cutover-preflight-"))
        self.write_candidate(folder)
        save(folder / "compose-environment.json", self.validate_compose(folder))
        result = {"ok": True, "image": self.image, "revision": self.revision,
                  "digest": image.get("Descriptor", {}).get("digest"), "platform": "linux/amd64",
                  "compose_merges_cleanly": True, **self.fleet_summary(before)}
        print(json.dumps(result))

    def snapshot(self):
        observed_at_ms = time.time_ns() // 1_000_000
        listing = self.api("/api/panel/vms")
        rows = listing if isinstance(listing, list) else listing["items"]
        slots = {}
        for row in rows:
            vid = row["id"]
            record = json.loads((self.vmroot / (vid + ".json")).read_text())
            detail = self.api("/api/panel/vms/" + urllib.parse.quote(vid, safe=""))
            kernel = detail.get("kernel") or {}
            health = kernel.get("codex_health") or kernel.get("rust_health") or kernel.get("go_health") or {}
            runtime = row.get("runtime") or {}
            shared_containerless = (
                health.get("mode") == "shared"
                and not runtime.get("container")
                and not runtime.get("container_id")
            )
            ci = inspect_container_optional("kin-" + vid) if shared_containerless else inspect_container("kin-" + vid)
            creds = self.vmroot / vid / "codex-credentials.json"
            identities = []
            if creds.is_file():
                identities = [{f: a.get(f) for f in ("id", "email", "chatgpt_account_id")} for a in json.loads(creds.read_text()).get("accounts", [])]
            protected = ("id", "name", "platform", "family", "created_at", "owner_user_id", "proxy", "timezone", "locale",
                         "fingerprint", "machine", "seed_policy", "policy", "allowed_models", "kernel", "dataplane", "crag_kernel_version")
            slots[vid] = {
                "protected_hash": digest({f: record.get(f) for f in protected}),
                "account_identity_hash": digest(identities),
                "status": row.get("status"), "schedulable": row.get("schedulable"),
                "schedule_config_hash": slot_schedule_config_hash(record),
                "schedule_state": row.get("schedule_state"),
                "restriction_reason": row.get("restriction_reason"),
                "restriction_until": row.get("restriction_until"),
                "unschedulable_reason": row.get("unschedulable_reason"),
                "inflight": row.get("inflight") or 0, "queue_depth": row.get("queue_depth") or 0,
                "healthy": health.get("status") == 200 and health.get("healthy") is True and health.get("process_up") is True,
                "container_id": ci["Id"] if ci else None,
                "started_at": ci["State"]["StartedAt"] if ci else None,
                "image_id": ci["Image"] if ci else None,
                "container_mounts_hash": digest(ci["Mounts"]) if ci else None,
            }
        paths = [self.root / ".env", *[Path(f) for f in self.compose_files]]
        paths.extend(f for f in self.mounts["/opt/vm2api/src/config"].rglob("*") if f.is_file())
        paths.extend(f for f in self.protected_vm_files())
        database = self.database_state()
        control = inspect_container(self.control["Name"].lstrip("/"))
        return {"control": control, "slots": slots, "files": {str(f): file_hash(f) for f in paths},
                "database": database, "observed_at_ms": observed_at_ms}

    def protected_vm_files(self):
        yield from protected_vm_files(self.vmroot)

    def fleet_summary(self, state):
        slots = state["slots"].values()
        # Paused and stopped slots can lose their controller-owned kernel during a swap.
        required = [s for s in slots if s["status"] not in ("paused", "stopped") or s["schedulable"] is not False]
        return {"slots": len(slots),
                "healthy": sum(s["healthy"] for s in slots),
                "required_kernels": len(required),
                "healthy_required_kernels": sum(s["healthy"] for s in required),
                "inflight": sum(s["inflight"] for s in slots),
                "queue_depth": sum(s["queue_depth"] for s in slots)}

    def browser_idle(self):
        require(not output(["docker", "ps", "-q", "--filter", "name=kin-browser-"]).strip(),
                "Browser is active; quiescent profile snapshot required first")

    # ---------- compose ----------

    def compose_prefix(self):
        prefix = ["docker", "compose", "-p", self.labels["com.docker.compose.project"]]
        for f in self.compose_files:
            prefix += ["-f", f]
        return prefix

    def base_compose_files(self):
        files = getattr(self, "compose_files", None) or []
        return [f for f in files if not is_backup_candidate(f, self.root)]

    def candidate_compose_prefix(self):
        base = self.base_compose_files()
        if not base:
            return self.compose_prefix()
        prefix = ["docker", "compose", "-p", self.labels["com.docker.compose.project"]]
        for f in base:
            prefix += ["-f", f]
        return prefix

    def compose_env(self):
        return {**os.environ, "VM2API_FORK_IMAGE": self.control["Config"]["Image"]}

    def candidate_file(self, folder):
        return folder / "compose.candidate.yml"

    def current_browser_image(self):
        if self.browser_image:
            return self.browser_image
        for item in self.control.get("Config", {}).get("Env") or []:
            if item.startswith("VM2API_BROWSER_IMAGE="):
                return item.split("=", 1)[1]
        return None

    def write_candidate(self, folder):
        candidate = self.candidate_file(folder)
        require(not candidate.exists(), "Candidate compose already exists in backup folder")
        content = f"services:\n  vm2api:\n    image: {self.image}\n    pull_policy: never\n"
        browser_image = self.current_browser_image()
        if browser_image:
            content += "    environment:\n      VM2API_BROWSER_IMAGE: " + json.dumps(browser_image) + "\n"
        candidate.write_text(content)
        candidate.chmod(0o600)
        return candidate

    def validate_compose(self, folder):
        candidate = self.candidate_file(folder)
        prefix = self.compose_prefix()
        candidate_prefix = self.candidate_compose_prefix()
        env = self.compose_env()
        old = json.loads(output(prefix + ["config", "--format", "json"], cwd=self.root, env=env))
        new = json.loads(output(candidate_prefix + ["-f", str(candidate), "config", "--format", "json"], cwd=self.root, env=env))
        require(new["services"]["vm2api"]["image"] == self.image, "Candidate image mismatch")
        environment = dict(new["services"]["vm2api"].get("environment", {}))
        if self.browser_image:
            require(environment.get("VM2API_BROWSER_IMAGE") == self.browser_image, "Candidate browser image mismatch")
            old["services"]["vm2api"].setdefault("environment", {})["VM2API_BROWSER_IMAGE"] = self.browser_image
        for config in (old, new):
            config["services"]["vm2api"].pop("image", None)
            config["services"]["vm2api"].pop("pull_policy", None)
        require(old == new, "Candidate changes more than the image")
        return environment

    # ---------- backup ----------

    def payload_paths(self):
        env = dict(item.split("=", 1) for item in self.control["Config"]["Env"] if "=" in item)
        root = Path(env.get("KIN_PROJECT_ROOT") or "/opt/vm2api")
        store = Path(env.get("KIN_SHARED_STORE_DIR") or root / "store")
        mounts = sorted(self.control["Mounts"], key=lambda m: len(m["Destination"]), reverse=True)
        paths = {}
        for key, target in {
            "spec": root / "src/config/claude-code-spec.json",
            "crag": root / "share/crag",
            "store-crag": store / "crag",
            "store-claude": store / "claude",
        }.items():
            for mount in mounts:
                if target.is_relative_to(mount["Destination"]):
                    if mount["Type"] in ("bind", "volume"):
                        paths[key] = Path(mount["Source"]) / target.relative_to(mount["Destination"])
                    break
        return paths

    def backup_payload(self, folder):
        # A missing pre-upgrade pointer or package must be missing again after rollback.
        payload = {}
        for key, target in self.payload_paths().items():
            exists = os.path.lexists(target)
            payload[key] = exists
            if exists:
                archive = folder / f"payload-{key}.tar.gz"
                subprocess.run(["tar", "-czpf", archive, "-C", target.parent, "--", target.name], check=True)
                subprocess.run(["tar", "-dzf", archive, "-C", target.parent], check=True)
        return payload

    def payload_rollback_commands(self, folder, manifest):
        check, restore, verify = [], [], []
        paths = self.payload_paths()
        require(set(paths) == set(manifest["payload"]), "Payload mounts differ from backup")
        for key, target in paths.items():
            if not manifest["payload"][key]:
                restore.append(shlex.join(["rm", "-rf", "--", str(target)]))
                verify.extend([shlex.join(["test", "!", flag, str(target)]) for flag in ("-e", "-L")])
                continue
            archive = folder / f"payload-{key}.tar.gz"
            checksum = manifest["sha256"][archive.name]
            check.append(shlex.join(["printf", "%s\n", checksum + "  " + str(archive)]) + " | sha256sum -c -")
            # Only replace the archived payload subtree. Its siblings include operator configuration.
            restore.append(shlex.join(["tar", "--recursive-unlink", "-xzpf", str(archive), "-C", str(target.parent)]))
            if key == "spec":
                # The entrypoint may re-publish the same spec with a fresh mtime.
                verify.append(shlex.join(["tar", "-xOzf", str(archive), "--", target.name]) +
                              " | " + shlex.join(["cmp", "-", str(target)]))
            else:
                verify.append(shlex.join(["tar", "-dzf", str(archive), "-C", str(target.parent)]))
        return check, restore, verify

    def backup(self):
        self.browser_idle()
        before = self.snapshot()
        summary = self.fleet_summary(before)
        require(summary["slots"] > 0 and summary["healthy_required_kernels"] == summary["required_kernels"],
                "Required kernels not fully healthy")
        parent = self.root / "backups"
        parent.mkdir(mode=0o700, exist_ok=True)
        folder = parent / ("cutover-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
        folder.mkdir(mode=0o700)
        save(folder / "before.json", before)
        save(folder / "compose-environment.json", self.validate_compose(folder) if self.candidate_file(folder).exists() else {})
        database_file, database_hash = self.backup_database(folder)
        payload = self.backup_payload(folder)

        def keep(member):
            if not (member.isfile() or member.isdir()):
                return None
            return member

        with tarfile.open(folder / "config.tar.gz", "w:gz", compresslevel=1) as tar:
            for src, name in [(self.root / ".env", ".env"), (self.mounts["/opt/vm2api/src/config"], "config")]:
                tar.add(src, arcname=name, filter=keep)
            for index, f in enumerate(self.compose_files):
                tar.add(f, arcname=f"compose/{index}-{Path(f).name}")
            for vid in before["slots"]:
                tar.add(self.vmroot / (vid + ".json"), arcname=f"vms/{vid}.json")
                for item in self.protected_vm_files():
                    rel = item.relative_to(self.vmroot).as_posix()
                    if rel.split("/")[0] == vid:
                        tar.add(item, arcname="vms/" + rel)
        with tarfile.open(folder / "config.tar.gz", "r:gz") as tar:
            names = set(tar.getnames())
            require(".env" in names and "config/routing.json" in names, "Config archive incomplete")
            require(all(f"vms/{vid}.json" in names for vid in before["slots"]), "Slot records missing from archive")
            require(any(name.endswith("codex-credentials.json") for name in names), "Credentials missing from archive")
        self.browser_idle()
        volumes = browser_volumes()
        if volumes:
            with tarfile.open(folder / "browser-profiles.tar.gz", "w:gz", compresslevel=1) as tar:
                for name, mountpoint in volumes.items():
                    tar.add(mountpoint, arcname=name, filter=keep)
            self.browser_idle()
            require(browser_volumes() == volumes, "Browser volume set changed during backup")
        require(inspect_container("vm2api")["Id"] == before["control"]["Id"], "Control changed during backup")
        save(folder / "manifest.json", {
            "database_quick_check": "ok", "database_sha256": database_hash, "database_file": database_file,
            "sha256": {n: file_hash(folder / n) for n in sorted(p.name for p in folder.iterdir() if p.suffix in (".gz", ".dump"))},
            "browser_volume_count": len(volumes), "browser_profiles_quiescent": True,
            "payload": payload, "slim": True, "excluded": list(REGENERABLE_VM_PATHS),
            "candidate_image": self.image, "revision": self.revision,
        })
        print(json.dumps({"fresh_backup": str(folder), "database_quick_check": "ok", "browser_volumes": len(volumes),
                          "free_bytes": shutil.disk_usage(self.root).free, **summary}))
        return folder

    def backup_database(self, folder):
        if self.postgres:
            container, user, database = self.postgres
            size = self.pg_rows("SELECT pg_database_size(current_database())")[0][0]
            require(shutil.disk_usage(folder).free > size + 512 * 1024**2, "Insufficient space for a fresh PostgreSQL backup")
            archive = folder / "postgres.dump"
            with archive.open("xb") as stream:
                subprocess.run(["docker", "exec", container, "pg_dump", "-U", user, "-d", database, "-Fc"],
                               stdout=stream, check=True)
            require(archive.stat().st_size > 0, "Empty PostgreSQL archive")
            with archive.open("rb") as stream:
                subprocess.run(["docker", "exec", "-i", container, "pg_restore", "--file=/dev/null"],
                               stdin=stream, check=True)
            save(folder / "database.json", self.database_state())
            return archive.name, file_hash(archive)

        dbfile = self.mounts["/opt/vm2api/data"] / "kin.db"
        require(shutil.disk_usage(self.root).free > dbfile.stat().st_size + 512 * 1024**2, "Insufficient space for a fresh backup")
        source = sqlite3.connect("file:" + str(dbfile) + "?mode=ro", uri=True)
        target = sqlite3.connect(folder / "kin.db")
        source.backup(target, pages=2048, sleep=0.01)
        source.close()
        require(target.execute("PRAGMA quick_check").fetchone()[0] == "ok", "Fresh SQLite backup failed quick_check")
        save(folder / "database.json", db_state(lambda query: target.execute(query).fetchall()))
        target.close()
        raw = folder / "kin.db"
        raw_hash = file_hash(raw)
        with raw.open("rb") as src, gzip.open(folder / "kin.db.gz", "xb", compresslevel=6) as dst:
            shutil.copyfileobj(src, dst, length=1024 * 1024)
        h = hashlib.sha256()
        with gzip.open(folder / "kin.db.gz", "rb") as restored:
            for chunk in iter(lambda: restored.read(1024 * 1024), b""):
                h.update(chunk)
        require(h.hexdigest() == raw_hash, "Backup compression round-trip failed")
        raw.unlink()  # Only the staging copy this run just made.

        return "kin.db.gz", raw_hash

    # ---------- deploy / verify ----------

    def wait_health(self):
        deadline = time.monotonic() + 120
        last_error = None
        while time.monotonic() < deadline:
            try:
                if self.api("/health", timeout=5).get("status") == "ok":
                    # Rust serves /health before its hosted Node panel can accept warm-up requests.
                    self.api("/api/panel/vms/fleet-status", timeout=5)
                    return
            except Exception as error:  # container may still be starting; retry until deadline
                last_error = error
            time.sleep(1)
        raise RuntimeError(f"Control health readiness timed out (last: {last_error})")

    def hold_and_drain(self):
        reason = HOLD_REASON_PREFIX + self.revision[:12]
        deadline = time.monotonic() + self.drain_timeout
        while True:
            try:
                return self.api("/api/panel/vms/schedule/hold", body={"reason": reason}, timeout=150)
            except urllib.error.HTTPError as e:
                if e.code != 409 or time.monotonic() > deadline:
                    raise
                time.sleep(10)

    def resume(self):
        return self.api("/api/panel/vms/schedule/resume", body={"reason": HOLD_REASON_PREFIX + self.revision[:12]})

    def warm_kernels(self, folder, before, timeout=1200):
        ids = [vid for vid, slot in before["slots"].items() if slot["status"] == "running"]
        if not ids:
            return
        actions = self.api("/api/panel/vms/fleet-status").get("actions", [])
        if "warm" not in actions:
            # Rollback to pre-warm-action images retains their original startup path.
            code = """
import fs from 'node:fs';
import {ensureCodexKernel} from '/opt/vm2api/src/lib/transport/codex-kernel-supervisor.mjs';
import {slotExec} from '/opt/vm2api/src/lib/vm/slot-runtime.mjs';
for (const id of IDS) {
  const vm = JSON.parse(fs.readFileSync('/opt/vm2api/vms/'+id+'.json','utf8'));
  const result = await ensureCodexKernel(slotExec('/opt/vm2api',vm),{timeoutMs:8000});
  if (!result.ok) process.exit(1);
}
""".replace("IDS", json.dumps(ids))
            result = subprocess.run(["docker", "exec", "-i", "vm2api", "node", "--input-type=module"],
                                    input=code, capture_output=True, text=True, timeout=timeout)
            (folder / "warm.log").write_text(result.stdout + result.stderr)
            (folder / "warm.log").chmod(0o600)
            require(result.returncode == 0, "Kernel warm-up failed; see restricted warm.log")
            return
        deadline = time.monotonic() + timeout
        warmed = []
        skipped = {}
        for vid in ids:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "Kernel warm-up timed out")
            # The long-lived controller must own the children it will later reload.
            report = self.api("/api/panel/vms/fleet-update",
                              body={"action": "warm", "ids": [vid], "concurrency": 1}, timeout=min(120, remaining))
            require(report.get("action") == "warm" and report.get("ok_count") == 1
                    and report.get("failed_count") == 0,
                    "Controller kernel warm-up failed")
            if report.get("skipped_count", 0):
                items = report.get("items", [])
                old = before["slots"][vid]
                # A healthy slot already out of rotation may intentionally have no credential.
                require(report["skipped_count"] == 1 and len(items) == 1 and items[0].get("id") == vid
                        and items[0].get("skip_reason") == "no_credential"
                        and old.get("schedulable") is False and old.get("healthy") is True,
                        "Controller kernel warm-up failed")
                detail = self.api("/api/panel/vms/" + urllib.parse.quote(vid, safe=""))
                health = (detail.get("kernel") or {}).get("rust_health") or {}
                require(health.get("status") == 200 and health.get("healthy") is True
                        and health.get("process_up") is True, "Controller kernel warm-up failed")
                skipped[vid] = "no_credential"
                save(folder / "warm-skipped.json", skipped)
                continue
            warmed.append(vid)
            save(folder / "warm.json", {"started": warmed})

    def verify(self, folder, before, target_image, revision, *, rollback=False):
        after = self.snapshot()
        save(folder / ("after-" + revision[:12] + ".json"), after)
        image = json.loads(output(["docker", "image", "inspect", target_image]))[0]
        require(after["control"]["Image"] == image["Id"], "Wrong running image")
        require(after["control"]["Config"]["Labels"].get("org.opencontainers.image.revision") == revision, "Wrong running revision")

        def mount_signature(control):
            return sorted((m["Type"], m["Source"], m["Destination"], m["RW"]) for m in control["Mounts"])

        require(mount_signature(after["control"]) == mount_signature(before["control"]), "Control mounts changed")
        if rollback:
            expected_env = dict(item.split("=", 1) for item in before["control"]["Config"]["Env"] if "=" in item)
        else:
            expected_env = dict(item.split("=", 1) for item in image["Config"]["Env"] if "=" in item)
            expected_env.update(json.loads((folder / "compose-environment.json").read_text()))
        actual_env = dict(item.split("=", 1) for item in after["control"]["Config"]["Env"] if "=" in item)
        require(actual_env == expected_env, "Effective container environment differs from Compose and image")
        require(set(after["slots"]) == set(before["slots"]), "Slot set changed")
        quota_state_changes = 0
        for vid, old in before["slots"].items():
            live = after["slots"][vid]
            slot_hash = hashlib.sha256(vid.encode()).hexdigest()[:12]
            fields = ("protected_hash", "account_identity_hash", "status", "schedulable",
                      "container_id", "started_at", "image_id", "container_mounts_hash")
            comparable_state = ("schedule_state",)
            has_schedule_metadata = "schedule_config_hash" in old
            if has_schedule_metadata:
                fields += ("schedule_config_hash", "unschedulable_reason")
                comparable_state += ("restriction_reason",)
            for field in fields:
                require(live[field] == old[field], f"Protected slot field changed: {slot_hash}:{field}")
            if any(live[field] != old[field] for field in comparable_state):
                require(has_schedule_metadata and can_vary_with_quota(old, before["observed_at_ms"])
                        and can_vary_with_quota(live, after["observed_at_ms"]),
                        f"Protected slot field changed: {slot_hash}:schedule_state")
                quota_state_changes += 1
        summary = self.fleet_summary(after)
        require(summary["healthy_required_kernels"] == summary["required_kernels"], "Not all required kernels healthy")
        expected_db = json.loads((folder / "database.json").read_text())
        additions = {}
        for table, expected_rows in expected_db["protected"].items():
            live_rows = after["database"]["protected"][table]
            for row_id, row_hash in expected_rows.items():
                require(live_rows.get(row_id) == row_hash, "Protected row removed or modified: " + table + ":" + row_id[:12])
            added = sorted(set(live_rows) - set(expected_rows))
            if added:
                additions[table] = added
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/cc", timeout=15) as response:
            require(response.status == 200 and b"<!doctype html>" in response.read().lower(), "Web console probe failed")
        return {"passed": True, "revision": revision, "image_id": image["Id"],
                "mounts_and_compose_environment_preserved": True, "protected_configuration_preserved": True,
                "account_identity_and_fingerprints_preserved": True, "slot_containers_unchanged": True,
                "protected_rows_unchanged": True, "business_additions_during_window": additions,
                "quota_state_changes": quota_state_changes,
                **summary}

    def rollback_script(self, folder, manifest):
        prefix = self.compose_prefix()
        script = folder / "rollback.sh"
        old_reference = self.control["Config"]["Image"]
        check, restore, verify = self.payload_rollback_commands(folder, manifest)
        commands = [
            "#!/bin/sh", "set -eu", "cd " + shlex.quote(str(self.root)),
            "export VM2API_FORK_IMAGE=" + shlex.quote(old_reference), *check,
            shlex.join(prefix + ["stop", "vm2api"]), *restore, *verify,
            shlex.join(prefix + ["up", "-d", "--no-deps", "--pull", "never", "vm2api"]), *verify,
        ]
        script.write_text("\n".join(commands) + "\n")
        script.chmod(0o700)
        return script

    def deploy(self, backup_dir):
        folder = Path(backup_dir)
        before = json.loads((folder / "before.json").read_text())
        if (inspect_container("vm2api")["Id"] != before["control"]["Id"] or
                "payload" not in json.loads((folder / "manifest.json").read_text())):
            # Stale baseline (e.g. an older cutover set): take a fresh one instead
            # of aborting, so a single deploy command stays sufficient.
            print(json.dumps({"stale_backup": str(folder), "action": "fresh_backup"}))
            folder = self.backup()
            before = json.loads((folder / "before.json").read_text())
        manifest = json.loads((folder / "manifest.json").read_text())
        require(manifest["database_quick_check"] == "ok", "Backup not validated")
        if self.postgres:
            require(manifest.get("database_file") == "postgres.dump" and
                    manifest.get("database_sha256") == file_hash(folder / "postgres.dump"),
                    "PostgreSQL backup is missing or its checksum changed")
        image = self.ensure_image()
        require(image["Config"]["Labels"].get("org.opencontainers.image.revision") == self.revision, "Candidate revision mismatch")
        candidate = self.candidate_file(folder) if self.candidate_file(folder).exists() else self.write_candidate(folder)
        save(folder / "compose-environment.json", self.validate_compose(folder))
        # Verify the backup while the old control is still serving. Refuse to roll
        # an operator's intervening package change back to a stale snapshot.
        check, _, verify = self.payload_rollback_commands(folder, manifest)
        subprocess.run(["sh", "-ec", "\n".join(check + verify)], check=True)
        rollback = self.rollback_script(folder, manifest)
        prefix = self.candidate_compose_prefix() + ["-f", str(candidate)]
        old_image = before["control"]["Image"]
        old_revision = before["control"]["Config"]["Labels"].get("org.opencontainers.image.revision")
        started = time.time()
        swapped = False
        resumed = False
        self.hold_and_drain()
        try:
            require(self.wait_idle(), "Requests did not go idle after the hold; nothing was replaced")
            immediate = self.snapshot()
            require(self.fleet_summary(immediate)["inflight"] == 0, "New request arrived before replacement")
            save(folder / "immediate-before.json", immediate)
            swapped = True
            with (folder / "compose-up.log").open("x") as log:
                result = subprocess.run(prefix + ["up", "-d", "--no-deps", "--pull", "never", "vm2api"],
                                        cwd=self.root, env=self.compose_env(), stdout=log, stderr=log, timeout=180)
            require(result.returncode == 0, "Compose replacement failed; see restricted log")
            self.wait_health()
            self.warm_kernels(folder, before)
            save(folder / "maintenance-resumed.json", self.resume())
            resumed = True
            result = self.verify(folder, before, self.image, self.revision)
            result.update({"deployed": True, "rollback_executed": False, "backup_dir": str(folder),
                           "seconds_to_verified": round(time.time() - started, 2)})
            save(folder / "deployment.json", result)
            print(json.dumps(result))
        except Exception as error:
            if not swapped:
                # Nothing was replaced: release the hold and stop. No rollback needed.
                self._release_hold(folder)
                raise
            with (folder / "rollback.log").open("a") as log:
                reverted = subprocess.run([str(rollback)], cwd=self.root, stdout=log, stderr=log)
            require(reverted.returncode == 0, "Rollback command failed; see restricted log")
            self.wait_health()
            subprocess.run(["sh", "-ec", "\n".join(verify)], check=True)
            self.warm_kernels(folder, before)
            self._release_hold(folder)
            result = self.verify(folder, before, old_image, old_revision, rollback=True)
            result.update({"deployed": False, "rollback_executed": True, "backup_dir": str(folder),
                           "failure_type": type(error).__name__, "failure": str(error)})
            save(folder / "rolled-back.json", result)
            print(json.dumps(result))
            raise SystemExit(1) from error
        finally:
            if not resumed:
                # Never leave production unschedulable, whatever path we took.
                self._release_hold(folder)

    def _release_hold(self, folder):
        try:
            save(folder / "maintenance-resumed.json", self.resume())
        except Exception as error:
            print(json.dumps({"warning": "maintenance hold may still be active", "error": str(error)}))

    def wait_idle(self, timeout=None):
        """Poll the lightweight fleet listing until nothing is in flight."""
        deadline = time.monotonic() + (timeout or self.drain_timeout)
        while time.monotonic() < deadline:
            listing = self.api("/api/panel/vms")
            rows = listing if isinstance(listing, list) else listing["items"]
            inflight = sum(row.get("inflight") or 0 for row in rows)
            queue = {} if isinstance(listing, list) else listing.get("pool_queue") or {}
            queued = queue.get("global_queue_depth") or 0
            if inflight == 0 and queued == 0:
                return True
            time.sleep(1)
        return False

    def prune_backups(self):
        dirs = sorted(self.root.glob("backups/cutover-*"), key=lambda p: p.name)
        for old in dirs[:-self.keep] if len(dirs) > self.keep else []:
            shutil.rmtree(old)
            print(json.dumps({"pruned_backup": str(old)}))


def protected_vm_files(vmroot):
    """Files under vms/ that cannot be regenerated from image + payload."""
    for item in vmroot.rglob("*"):
        if not item.is_file():
            continue
        rel = item.relative_to(vmroot).as_posix()
        parts = rel.split("/")
        if len(parts) < 2 or parts[0].endswith(".json"):
            continue
        inner = "/".join(parts[1:])
        if any(inner == r or inner.startswith(r + "/") for r in REGENERABLE_VM_PATHS):
            continue
        if inner.startswith("run/") and inner.endswith(".sock"):
            continue
        yield item


def install_cutover(root, repo):
    """Copy this script to a stable host path and write a no-flag wrapper."""
    target = root / "deploy" / "fork" / "cutover.py"
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    shutil.copy2(Path(__file__).resolve(), target)
    target.chmod(0o700)
    wrapper = Path(os.environ.get("VM2API_CUTOVER_BIN", "/usr/local/bin/vm2api-cutover"))
    wrapper.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    wrapper.write_text(
        "#!/bin/sh\n"
        f"exec python3 {shlex.quote(str(target))} "
        '--repo "${VM2API_IMAGE_REPO:-' + repo + '}" "$@"\n'
    )
    wrapper.chmod(0o755)
    print(json.dumps({"installed": str(target), "wrapper": str(wrapper), "default_repo": repo,
                      "next": "vm2api-cutover preflight --release <SHA>"}))


def db_state(fetch):
    protected = {}
    for table, columns in PROTECTED_COLUMNS.items():
        rows = {}
        for row in fetch("SELECT " + ",".join(columns) + " FROM " + table + " ORDER BY id"):
            rows[hashlib.sha256(str(row[0]).encode()).hexdigest()] = digest([list(row)])
        protected[table] = rows
    return {
        "counts": {t: fetch("SELECT COUNT(*) FROM " + t)[0][0] for t in ("users", "api_keys", "accounts", "vms", "usage_logs")},
        "protected": protected,
        "migrations": fetch("SELECT version,name,checksum FROM schema_migrations ORDER BY version"),
    }


def browser_volumes():
    names = output(["docker", "volume", "ls", "--filter", "name=kin-browser-profile-", "--format", "{{.Name}}"]).splitlines()
    volumes = json.loads(output(["docker", "volume", "inspect", *names])) if names else []
    return {v["Name"]: v["Mountpoint"] for v in volumes}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["backup", "deploy", "verify", "preflight", "install"])
    parser.add_argument("--release", help="Commit SHA; resolves ghcr.io/yygqzzk/vm2api:fork-<SHA>")
    parser.add_argument("--repo", default=os.environ.get("VM2API_IMAGE_REPO", "ghcr.io/yygqzzk/vm2api"))
    parser.add_argument("--image", help="Image reference (default with --release: <repo>:fork-<SHA>)")
    parser.add_argument("--browser-image", help="Optional same-revision browser image reference; preserves the previous image for rollback")
    parser.add_argument("--revision", help="Expected OCI revision label (default with --release: release SHA)")
    parser.add_argument("--root", default="/opt/vm2api")
    parser.add_argument("--container", default="vm2api")
    parser.add_argument("--backup-dir", default=None, help="deploy/verify: existing backup folder (default: newest cutover-*)")
    parser.add_argument("--keep-backups", type=int, default=3, help="Cutover backup sets to keep after a successful deploy")
    parser.add_argument("--drain-timeout", type=int, default=900, help="Seconds to hold scheduling while in-flight requests drain")
    args = parser.parse_args()
    require(args.action == "install" or bool(args.release or (args.image and args.revision)), "Pass --release SHA, or both --image and --revision")
    if args.action == "install":
        os.umask(0o077)
        install_cutover(Path(args.root), args.repo)
        return
    if args.release:
        args.revision = args.revision or args.release
        args.image = args.image or f"{args.repo}:fork-{args.release}"
    os.umask(0o077)
    cutover = Cutover(args)
    if args.action == "preflight":
        cutover.preflight()
        return
    if args.action == "backup":
        cutover.backup()
        return
    backup_dir = args.backup_dir
    if not backup_dir:
        dirs = sorted(Path(args.root).glob("backups/cutover-*"), key=lambda p: p.name)
        if not dirs and args.action == "deploy":
            backup_dir = str(cutover.backup())
        else:
            require(dirs, "No cutover backup found; run backup first")
            backup_dir = str(dirs[-1])
    if args.action == "deploy":
        cutover.deploy(backup_dir)
        cutover.prune_backups()
    else:
        folder = Path(backup_dir)
        before = json.loads((folder / "before.json").read_text())
        result = cutover.verify(folder, before, args.image, args.revision)
        save(folder / "verified.json", result)
        print(json.dumps(result))


if __name__ == "__main__":
    main()
