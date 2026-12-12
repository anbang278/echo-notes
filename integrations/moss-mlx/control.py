"""Manage this installation only. Never take ownership of another listener."""
import fcntl
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from service import RUNTIME, PORT, private_key
from job_store import atomic_write_json

OWNER = RUNTIME / "owner.json"
SERVICE = ROOT / "service.py"


def health():
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=2)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        if response.status != 200:
            return None
        current = json.loads(response.read(1024))
        if isinstance(current, dict) and current.get("service") == "echonotes-moss-asr":
            return current
    except (ValueError, OSError, http.client.HTTPException):
        pass
    finally:
        connection.close()
    return None


def snapshot(pid):
    return subprocess.check_output(["/bin/ps", "-ww", "-p", str(pid), "-o", "lstart=,command="],
                                   stderr=subprocess.DEVNULL, text=True).strip()


def verify_owner(owner, current):
    pid = owner.get("pid")
    if (type(pid) is not int or pid <= 1 or not current
            or current.get("instance_id") != owner.get("instance_id")):
        return False
    try:
        return (os.getpgid(pid) == pid and snapshot(pid) == owner["snapshot"]
                and owner["snapshot"].endswith(f" -I -B {SERVICE} {owner['instance_id']}"))
    except (OSError, KeyError, subprocess.CalledProcessError):
        return False


def start():
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind(("127.0.0.1", PORT))
        except OSError:
            sys.exit("端口已在使用，未接管其他实例。")
    instance = secrets.token_hex(16)
    child = subprocess.Popen([sys.executable, "-I", "-B", str(SERVICE), instance], cwd=ROOT,
                             start_new_session=True, stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(300):
            if child.poll() is not None:
                sys.exit("启动失败，请检查模型、端口和运行依赖。")
            status = health()
            if status and status.get("instance_id") == instance:
                owner = dict(instance_id=instance, pid=child.pid, snapshot=snapshot(child.pid))
                if not verify_owner(owner, status):
                    sys.exit("无法核验新实例。")
                atomic_write_json(OWNER, owner)
                print("started", instance)
                return
            time.sleep(0.1)
        sys.exit("模型校验或启动超时。")
    except BaseException:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=10)
        raise


def stop():
    if not OWNER.is_file():
        sys.exit("没有本目录的启动记录，未停止服务。")
    owner = json.loads(OWNER.read_text())
    status = health()
    if not verify_owner(owner, status) or status.get("status") != "ready":
        sys.exit("服务正在使用或实例身份不符，未停止服务。")
    pid = owner["pid"]
    os.kill(pid, signal.SIGTERM)
    for _ in range(100):
        try:
            if snapshot(pid) != owner["snapshot"]:
                break
        except subprocess.CalledProcessError:
            break
        time.sleep(0.1)
    else:
        sys.exit("实例尚未退出。")
    OWNER.unlink()
    print("stopped", owner["instance_id"])


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2 or sys.argv[1] not in ("status", "start", "stop", "copy-key"):
        sys.exit("Expected start, status, stop or copy-key.")
    credential = private_key(RUNTIME)
    with (RUNTIME / "control.lock").open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        if sys.argv[1] == "copy-key":
            subprocess.run(["/usr/bin/pbcopy"], input=credential, check=True)
        elif sys.argv[1] == "status":
            print(json.dumps(health() or {"status": "unavailable"}))
        elif sys.argv[1] == "start":
            start()
        else:
            stop()
