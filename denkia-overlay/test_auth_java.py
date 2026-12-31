#!/usr/bin/env python3
"""Compile and test the actual patched Auth.java against a mock Tasmota 16 CSRF server."""

import base64
import json
import pathlib
import socket
import subprocess
import tempfile
import threading

ROOT = pathlib.Path(__file__).resolve().parent.parent
AUTH_JAVA = ROOT / "plafond-led-app" / "app" / "src" / "main" / "java" / "nl" / "dijkman" / "plafondled" / "Auth.java"
TEST_USER = "admin"
TEST_PASS = "testpw123"
EXPECTED_AUTH = "Basic " + base64.b64encode(f"{TEST_USER}:{TEST_PASS}".encode("utf-8")).decode("ascii")
RESP_OBJ = {
    "ok": True,
    "msg": "Conexão OK • Pi-hole",
    "total": 316224,
    "blocked": 43035,
    "domains_total": 219892,
}


def chunked_bytes(payload: bytes) -> bytes:
    mid = max(1, len(payload) // 2)
    parts = [payload[:mid], payload[mid:]]
    out = bytearray()
    for p in parts:
        out.extend(f"{len(p):x}\r\n".encode("ascii"))
        out.extend(p)
        out.extend(b"\r\n")
    out.extend(b"0\r\n\r\n")
    return bytes(out)


class MockTasmota:
    def __init__(self) -> None:
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.sock.listen(16)
        self.running = True
        self.log: list[dict] = []
        self.force_eof_hits = 0
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.running = False
        try:
            self.sock.close()
        except Exception:
            pass

    def _serve(self) -> None:
        while self.running:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(3)
            buf = b""
            while b"\r\n\r\n" not in buf and len(buf) < 16384:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                buf += chunk
            head = buf.split(b"\r\n\r\n", 1)[0].decode("iso-8859-1", errors="replace")
            lines = head.split("\r\n")
            req_line = lines[0]
            parts = req_line.split(" ")
            path = parts[1] if len(parts) > 1 else "/"
            hdrs: dict[str, str] = {}
            for ln in lines[1:]:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    hdrs[k.strip().lower()] = v.strip()

            auth = hdrs.get("authorization", "")
            ref = hdrs.get("referer", "")
            ref_ok = ref.lower().startswith("http://127.0.0.1/") or ref.lower().startswith(f"http://127.0.0.1:{self.port}/")

            with self.lock:
                rec = {"path": path, "auth": auth, "referer": ref, "action": ""}
                self.log.append(rec)

            # Force 0-byte EOF on first hit for /pihole/api?...&force_eof=1 to exercise rawHttpGet
            if "force_eof=1" in path:
                with self.lock:
                    self.force_eof_hits += 1
                    hit = self.force_eof_hits
                if hit == 1:
                    rec["action"] = "force_eof_0bytes"
                    return

            # Exact Tasmota HttpCheckPriviledgedAccess():
            # 1) WebAuthenticate() -> 401 with Basic challenge
            if auth != EXPECTED_AUTH:
                rec["action"] = "401_auth"
                resp = (
                    b"HTTP/1.1 401 Unauthorized\r\n"
                    b"Content-Type: text/html\r\n"
                    b'WWW-Authenticate: Basic realm="Login Required"\r\n'
                    b"Content-Length: 0\r\n"
                    b"Connection: close\r\n\r\n"
                )
                conn.sendall(resp)
                return

            # 2) HttpCheckReferer() -> SO128 OFF drops TCP with 0 bytes if Referer invalid/missing
            if not ref_ok:
                rec["action"] = "csrf_0bytes"
                return

            # 3) Success: chunked multibyte UTF-8 JSON
            rec["action"] = "200_ok"
            body = json.dumps(RESP_OBJ, ensure_ascii=False).encode("utf-8")
            hdr = (
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                "Server: Tasmota/16.0.0.8 (ESP32-S3)\r\n"
                "Transfer-Encoding: chunked\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii")
            conn.sendall(hdr + chunked_bytes(body))
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass


STUBS = {
    "android/content/SharedPreferences.java": """
package android.content;
public interface SharedPreferences {
    String getString(String key, String defValue);
    Editor edit();
    interface Editor {
        Editor putString(String key, String value);
        void apply();
    }
}
""",
    "android/content/Context.java": """
package android.content;
import java.util.HashMap;
import java.util.Map;
public class Context {
    public static final int MODE_PRIVATE = 0;
    private final Map<String, String> store = new HashMap<>();
    public Context getApplicationContext() { return this; }
    public SharedPreferences getSharedPreferences(String name, int mode) {
        return new SharedPreferences() {
            public String getString(String k, String d) { return store.containsKey(k) ? store.get(k) : d; }
            public Editor edit() {
                return new Editor() {
                    public Editor putString(String k, String v) { store.put(k, v); return this; }
                    public void apply() { }
                };
            }
        };
    }
}
""",
    "android/util/Base64.java": """
package android.util;
public class Base64 {
    public static final int NO_WRAP = 2;
    public static String encodeToString(byte[] input, int flags) {
        return java.util.Base64.getEncoder().encodeToString(input);
    }
}
""",
    "org/json/JSONObject.java": """
package org.json;
import java.util.Collections;
import java.util.Iterator;
public class JSONObject {
    public JSONObject(String s) { }
    public Iterator<String> keys() { return Collections.emptyIterator(); }
    public String optString(String k, String d) { return d; }
}
""",
    "nl/dijkman/plafondled/BuildConfig.java": """
package nl.dijkman.plafondled;
public final class BuildConfig {
    public static final String VERSION_NAME = "29.68-test";
}
""",
    "nl/dijkman/plafondled/Home.java": """
package nl.dijkman.plafondled;
final class Home {
    static void check(String host) throws Exception { }
}
""",
    "nl/dijkman/plafondled/AuthTestRunner.java": """
package nl.dijkman.plafondled;
public class AuthTestRunner {
    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(args[0]);
        String mode = args[1];
        String pw = args.length > 2 ? args[2] : "";
        String url;
        if ("A".equals(mode)) url = "http://127.0.0.1:" + port + "/pihole/api?action=mini";
        else if ("B".equals(mode)) url = "http://127.0.0.1:" + port + "/pihole/api?action=mini&force_eof=1";
        else if ("C".equals(mode)) url = "http://127.0.0.1:" + port + "/pihole/api?action=mini&wrong=1";
        else url = "http://127.0.0.1:" + port + "/cm?cmnd=Status";
        String[] r = Auth.request(url, null, 3000, 3000, pw);
        System.out.println("CODE=" + r[0]);
        System.out.println("BODY=" + r[1]);
    }
}
""",
}


def run_case(cp: str, port: int, mode: str, pw: str) -> tuple[str, str]:
    proc = subprocess.run(
        ["java", "-Dfile.encoding=UTF-8", "-cp", cp, "nl.dijkman.plafondled.AuthTestRunner", str(port), mode, pw],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    code = ""
    body = ""
    for line in proc.stdout.splitlines():
        if line.startswith("CODE="):
            code = line[5:]
        elif line.startswith("BODY="):
            body = line[5:]
    return code, body


def main() -> int:
    if not AUTH_JAVA.is_file():
        raise FileNotFoundError(f"Auth.java not found: {AUTH_JAVA}")

    with tempfile.TemporaryDirectory() as td:
        tmp = pathlib.Path(td)
        src_dir = tmp / "src"
        out_dir = tmp / "out"
        out_dir.mkdir(parents=True)

        java_files: list[str] = []
        for rel, content in STUBS.items():
            fp = src_dir / rel
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(content.lstrip(), encoding="utf-8")
            java_files.append(str(fp))

        auth_dst = src_dir / "nl" / "dijkman" / "plafondled" / "Auth.java"
        auth_dst.write_text(AUTH_JAVA.read_text(encoding="utf-8"), encoding="utf-8")
        java_files.append(str(auth_dst))

        subprocess.run(["javac", "-encoding", "UTF-8", "-d", str(out_dir), *java_files], check=True)
        print("[OK] Compiled patched Auth.java with javac")

        srv = MockTasmota()
        srv.start()
        try:
            # Scenario A: preemptive Basic Auth + Referer on 1st request
            srv.log.clear()
            code, body = run_case(str(out_dir), srv.port, "A", TEST_PASS)
            assert code == "200", f"Scenario A expected 200, got {code} ({body!r})"
            parsed = json.loads(body)
            assert parsed == RESP_OBJ, f"Scenario A body mismatch: {parsed!r}"
            assert len(srv.log) == 1, f"Scenario A expected 1 request (preemptive), got {len(srv.log)}: {srv.log}"
            assert srv.log[0]["action"] == "200_ok", f"Scenario A action: {srv.log[0]}"
            print("[PASS] Scenario A: Preemptive Basic + Referer passed on 1st request (200 UTF-8 JSON)")

            # Scenario B: force 0-byte EOF on 1st attempt -> rawHttpGet fallback + Referer + unchunk UTF-8
            srv.log.clear()
            srv.force_eof_hits = 0
            code, body = run_case(str(out_dir), srv.port, "B", TEST_PASS)
            assert code == "200", f"Scenario B expected 200, got {code} ({body!r})"
            parsed = json.loads(body)
            assert parsed == RESP_OBJ, f"Scenario B body mismatch: {parsed!r}"
            assert len(srv.log) == 2, f"Scenario B expected 2 requests, got {len(srv.log)}: {srv.log}"
            assert srv.log[0]["action"] == "force_eof_0bytes", f"Scenario B hit 1: {srv.log[0]}"
            assert srv.log[1]["action"] == "200_ok", f"Scenario B hit 2 (rawHttpGet): {srv.log[1]}"
            print("[PASS] Scenario B: 0-byte EOF -> rawHttpGet fallback sent Referer+Auth and unchunked UTF-8 JSON")

            # Scenario C: wrong password -> clean 401 (no IOException)
            srv.log.clear()
            code, body = run_case(str(out_dir), srv.port, "C", "wrongpw")
            assert code == "401", f"Scenario C expected 401, got {code}"
            assert all(x["action"] == "401_auth" for x in srv.log), f"Scenario C log: {srv.log}"
            print("[PASS] Scenario C: Wrong password returned clean 401 without IOException")

            # Scenario D: /cm?cmnd=Status -> sends Referer and never triggers csrf_0bytes
            srv.log.clear()
            code, body = run_case(str(out_dir), srv.port, "D", TEST_PASS)
            assert code == "200", f"Scenario D expected 200, got {code}"
            assert all(x["action"] != "csrf_0bytes" for x in srv.log), f"Scenario D triggered csrf_0bytes: {srv.log}"
            assert any(x["referer"].lower().startswith("http://127.0.0.1") for x in srv.log), f"Scenario D missing Referer: {srv.log}"
            print("[PASS] Scenario D: /cm?cmnd=Status sent Referer and returned 200 (no 0-byte CSRF drop)")
        finally:
            srv.stop()

    print("ALL_AUTH_JAVA_TESTS_PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
