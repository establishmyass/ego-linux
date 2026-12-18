#!/usr/bin/env python3
"""Opt-in: real FUSE/Podman and two mapped client UIDs; dummy data only."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

repo = Path(__file__).resolve().parents[1]
root = Path(tempfile.mkdtemp(prefix="ego-private-integration-"))
root.chmod(0o711)
client_code = root / "client"
client_code.mkdir(mode=0o755)
for name in ["src", "bin"]:
    shutil.copytree(repo / name, client_code / name)
shutil.copy(repo / "package.json", client_code / "package.json")
env = dict(os.environ, EGO_PRIVATE_HOME=str(root / "vaults"),
           EGO_BROWSER_SERVICE_DIR=str(root / "sockets"))
# Keep Podman's runtime stable; only the launcher mount area needs this test root.
env["XDG_RUNTIME_DIR"] = os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
prefix = "check-" + secrets.token_hex(4)
profiles = [prefix + "-codex", prefix + "-pi"]
password = secrets.token_urlsafe(32)
canary = "DUMMY_PRIVATE_COOKIE_" + secrets.token_hex(24)
origin = "http://127.0.0.1:8123"
transport_only = sys.argv[1:] == ["--transport-only"]
assert not sys.argv[1:] or transport_only, "Only --transport-only is supported"


def run(*args, input=None, check=True):
    result = subprocess.run(args, input=input, text=True, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    if check and result.returncode:
        raise AssertionError(f"{args[0]} failed: {result.stderr[-2500:]} {result.stdout[-1000:]}")
    return result


def admin(action, profile, *args, secret=None, check=True):
    return run("bash", str(repo / "scripts/private-profile.sh"), action, profile,
               *map(str, args), input=secret, check=check)


def client(index, profile, action, *args, check=True):
    return run("podman", "unshare", "setpriv", f"--reuid={index + 1}", f"--regid={index + 1}",
               "--clear-groups", "node", str(client_code / "bin/ego-browser"), "remote", "--profile", profile,
               "--socket", str(root / "sockets" / profile / "browser.sock"), action, *args, check=check)


def start_transport(profile, uid):
    # Test the container/ACL boundary independently when host FUSE setup is pending.
    data = root / "dummy-plain" / profile
    control = root / "sockets" / profile
    data.mkdir(parents=True, mode=0o700)
    control.mkdir(parents=True, mode=0o700)
    (root / "sockets").chmod(0o711)
    run("setfacl", "-m", f"u:{uid}:rx", str(control))
    policy = json.loads(Path("/usr/share/containers/seccomp.json").read_text())
    for rule in policy["syscalls"]:
        rule["names"] = [name for name in rule["names"] if name != "chroot"]
    policy["syscalls"] = [rule for rule in policy["syscalls"] if rule["names"]]
    policy["syscalls"].append({"names": ["chroot"], "action": "SCMP_ACT_ALLOW", "args": []})
    seccomp = root / "seccomp.json"
    seccomp.write_text(json.dumps(policy))
    run("podman", "run", "--detach", "--name", f"ego-private-{os.getuid()}-{profile}",
        "--pull", "never", "--userns", "keep-id", "--user", f"{os.getuid()}:{os.getgid()}",
        "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--security-opt", f"seccomp={seccomp}", "--pids-limit", "256", "--memory", "1g",
        "--memory-swap", "1g", "--ulimit", "core=0:0", "--network", "pasta:--no-map-gw",
        "--ipc", "private", "--log-driver", "none", "--tmpfs", "/tmp:rw,size=128m,mode=1777",
        "--shm-size", "256m", "--mount", f"type=bind,src={data},dst=/data",
        "--mount", f"type=bind,src={control},dst=/control",
        env.get("EGO_PRIVATE_IMAGE", "localhost/ego-browser-private:dev"),
        "--profile", profile, "--socket", "/control/browser.sock", "--origins", origin)
    for _ in range(150):
        if (control / "browser.sock").exists():
            break
        time.sleep(0.1)
    assert (control / "browser.sock").exists(), "Container did not create socket"
    run("setfacl", "-m", f"u:{uid}:rw", str(control / "browser.sock"))


def start_site(profile):
    container = f"ego-private-{os.getuid()}-{profile}"
    fixture = """const http=require('node:http');
http.createServer((req,res)=>{
 if(req.url==='/login') res.setHeader('set-cookie', 'session=CANARY; HttpOnly; Path=/; Max-Age=3600');
 res.setHeader('content-type','text/html');
 res.end('<h1>'+((req.headers.cookie||'').includes('CANARY')?'Signed in':'Guest')+'</h1>');
}).listen(8123,'127.0.0.1');""".replace("CANARY", canary)
    run("podman", "exec", "--detach", container, "node", "-e", fixture)
    for _ in range(50):
        ready = run("podman", "exec", container, "node", "-e",
                    "fetch('http://127.0.0.1:8123').then(()=>process.exit(0)).catch(()=>process.exit(1))", check=False)
        if ready.returncode == 0:
            return
        time.sleep(0.1)
    raise AssertionError("Fixture site did not start")


def observe(index, profile, text):
    for _ in range(50):
        view = client(index, profile, "snapshot").stdout
        assert canary not in view
        if text in view:
            return
        time.sleep(0.1)
    raise AssertionError(f"Missing {text}: {view}")


try:
    mappings = [list(map(int, line.split())) for line in run("podman", "unshare", "cat", "/proc/self/uid_map").stdout.splitlines()]
    def host_uid(uid):
        for inside, outside, count in mappings:
            if inside <= uid < inside + count:
                return outside + uid - inside
        raise AssertionError("Need two subordinate UIDs for isolation test")

    for i, profile in enumerate(profiles):
        if transport_only:
            start_transport(profile, host_uid(i + 1))
        else:
            admin("create", profile, host_uid(i + 1), origin, secret=password + "\n" + password + "\n")
            wrong = admin("unlock", profile, secret="wrong-passphrase\n", check=False)
            assert wrong.returncode != 0
            assert "locked (" in admin("status", profile).stdout
            admin("unlock", profile, secret=password + "\n")
            assert "unlocked (" in admin("status", profile).stdout
        status = json.loads(client(i, profile, "status").stdout)
        assert status == {"profile": profile, "ready": True}
        assert client(1 - i, profile, "status", check=False).returncode != 0, "Other client reached socket"
        sensitive = (root / "dummy-plain" / profile / "profiles" / profile / "chrome-data/Local State"
                     if transport_only else root / "vaults" / profile / "cipher/gocryptfs.conf")
        assert sensitive.exists(), "Privacy assertion must test an existing file"
        denied = run("podman", "unshare", "setpriv", f"--reuid={i+1}", f"--regid={i+1}", "--clear-groups",
                     "cat", str(sensitive), check=False)
        assert denied.returncode != 0, "Client read encrypted profile configuration"
        if not transport_only:
            mount = Path(env["XDG_RUNTIME_DIR"]) / "ego-private" / profile
            (mount / "storage-canary").write_text(canary)
            plaintext = mount / "profiles" / profile / "chrome-data/Local State"
            assert plaintext.exists()
            for protected in [plaintext, mount / "storage-canary"]:
                denied = run("podman", "unshare", "setpriv", f"--reuid={i+1}", f"--regid={i+1}",
                             "--clear-groups", "cat", str(protected), check=False)
                assert denied.returncode != 0, "Client accessed the decrypted mount"
        container = f"ego-private-{os.getuid()}-{profile}"
        start_site(profile)
        client(i, profile, "navigate", origin + ("/login" if i == 0 else "/"))
        client(i, profile, "navigate", origin)
        observe(i, profile, "Signed in" if i == 0 else "Guest")
        processes = run("podman", "top", container, "args").stdout
        assert "--remote-debugging-pipe" in processes
        assert "--remote-debugging-port" not in processes
        assert "--no-sandbox" not in processes

    for profile in profiles:
        if transport_only:
            container = f"ego-private-{os.getuid()}-{profile}"
            run("podman", "stop", "--time", "30", container)
            assert run("podman", "inspect", "--format", "{{.State.ExitCode}}", container).stdout.strip() == "0"
        else:
            admin("lock", profile)
            assert "locked (" in admin("status", profile).stdout
        assert not (root / "sockets" / profile / "browser.sock").exists()
        for path in (root / "vaults" / profile / "cipher").rglob("*"):
            if path.is_file():
                assert canary.encode() not in path.read_bytes(), "Cookie marker found in encrypted backing files"
    if not transport_only:
        profile = profiles[0]
        admin("unlock", profile, secret=password + "\n")
        start_site(profile)
        client(0, profile, "navigate", origin)
        observe(0, profile, "Signed in")
        mount = Path(env["XDG_RUNTIME_DIR"]) / "ego-private" / profile
        assert (mount / "storage-canary").read_text() == canary
        holder = subprocess.Popen(["sleep", "60"], cwd=mount)
        try:
            busy = admin("lock", profile, check=False)
            assert busy.returncode != 0, "Busy mount incorrectly reported locked"
            assert "unlocked (" in admin("status", profile).stdout
        finally:
            holder.terminate()
            holder.wait(timeout=5)
        admin("lock", profile)
        assert not os.path.ismount(mount)
        assert not list(mount.iterdir()), "Plaintext remains under unmounted directory"
    print(json.dumps({"mode": "container transport only" if transport_only else "encrypted containers",
                     "passed": ["client UID authorization and cross-client denial", "profile files inaccessible to clients",
                                 "distinct cookie sessions", "CDP pipe only; no sandbox-disable flag",
                                 "clean shutdown removes sockets"],
                     "encrypted_lifecycle_tested": not transport_only,
                     "lock_unlock_restores_login_and_busy_lock_fails": not transport_only}, indent=2))
finally:
    for profile in profiles:
        run("podman", "rm", "--force", f"ego-private-{os.getuid()}-{profile}", check=False)
        mount = Path(env["XDG_RUNTIME_DIR"]) / "ego-private" / profile
        if os.path.ismount(mount):
            run("fusermount3", "-u", str(mount), check=False)
        if os.path.ismount(mount):
            raise RuntimeError(f"Unmount failed; fixtures retained at {root}")
        if mount.exists():
            mount.rmdir()
    shutil.rmtree(root)
