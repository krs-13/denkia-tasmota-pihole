#!/usr/bin/env python3
"""Apply the isolated DenkIA Pi-hole overlay onto upstream plafond-led-app."""

import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
OVERLAY = Path(__file__).resolve().parent
APP = ROOT / "plafond-led-app"
ASSETS = APP / "app" / "src" / "main" / "assets"
MANIFEST = APP / "app" / "src" / "main" / "AndroidManifest.xml"
GRADLE = APP / "app" / "build.gradle"
JAVA_DIR = APP / "app" / "src" / "main" / "java" / "nl" / "dijkman" / "plafondled"

NEW_PKG = "com.krs13.denkia"
OLD_PKG = "nl.dijkman.plafondled"
FORK_REPO = "krs-13/denkia-tasmota-pihole"


def patch_file(path: Path, fn) -> bool:
    txt = path.read_text(encoding="utf-8")
    new_txt = fn(txt)
    if new_txt != txt:
        path.write_text(new_txt, encoding="utf-8")
        return True
    return False


def main() -> int:
    # 1. Copy overlay assets
    shutil.copy2(OVERLAY / "pihole_ext.css", ASSETS / "pihole_ext.css")
    shutil.copy2(OVERLAY / "pihole_ext.js", ASSETS / "pihole_ext.js")

    # 2. Inject CSS/JS + point auto-updater to DenkIA fork
    index_html = ASSETS / "index.html"
    patch_file(index_html, lambda s: (
        s.replace("</head>", '<link rel="stylesheet" href="pihole_ext.css">\n</head>', 1)
        if "pihole_ext.css" not in s else s
    ))
    patch_file(index_html, lambda s: (
        s.replace("</body>", '<script src="pihole_ext.js"></script>\n</body>', 1)
        if "pihole_ext.js" not in s else s
    ))
    patch_file(index_html, lambda s: (
        s.replace(
            "https://api.github.com/repos/ldijkman/Tasmota-android-test/releases/latest",
            f"https://api.github.com/repos/{FORK_REPO}/releases/latest",
        ).replace(
            "https://github.com/ldijkman/Tasmota-android-test/releases/latest",
            f"https://github.com/{FORK_REPO}/releases/latest",
        )
    ))

    # 3. Side-by-side applicationId + strictly increasing DenkIA versionCode
    build_num = int(os.environ.get("DENKIA_BUILD_NUM", "0") or "0")
    def patch_gradle(s: str) -> str:
        s = re.sub(
            r"applicationId\s+'nl\.dijkman\.plafondled'",
            f"applicationId '{NEW_PKG}'",
            s,
        )
        if build_num > 0:
            mc = re.search(r"versionCode\s+(\d+)", s)
            mv = re.search(r"versionName\s+'([^']+)'", s)
            if mc:
                up_code = int(mc.group(1))
                dk_code = up_code * 1000 + build_num
                s = re.sub(r"versionCode\s+\d+", f"versionCode {dk_code}", s, count=1)
                print(f"versionCode: {up_code} -> {dk_code}")
            if mv:
                up_name = mv.group(1)
                dk_name = f"{up_name}-denkia.{build_num}"
                s = re.sub(r"versionName\s+'[^']+'", f"versionName '{dk_name}'", s, count=1)
                print(f"versionName: {up_name} -> {dk_name}")
        return s
    patch_file(GRADLE, patch_gradle)

    # 4. App label + FileProvider authority + intent scheme collision avoidance
    patch_file(MANIFEST, lambda s: (
        re.sub(r'android:label="[^"]*"', 'android:label="DenkIA"', s, count=1)
        .replace(f"{OLD_PKG}.apk", f"{NEW_PKG}.apk")
    ))

    # 5. Java constants (provider authority + broadcast actions + updater allowlist)
    for jf in JAVA_DIR.glob("*.java"):
        patch_file(jf, lambda s: (
            s.replace(f'"{OLD_PKG}.apk"', f'"{NEW_PKG}.apk"')
            .replace(f'"{OLD_PKG}.', f'"{NEW_PKG}.')
            .replace(
                "https://github.com/ldijkman/Tasmota-android-test/releases/download/",
                f"https://github.com/{FORK_REPO}/releases/download/",
            )
        ))

    # 5b. Avoid stale OkHttp keep-alive socket errors against Tasmota ESP32:
    #     - Preemptive Basic Auth for /pihole/ (no 401 roundtrip)
    #     - Raw java.net.Socket HTTP/1.1 GET fallback when OkHttp throws IOException
    auth_java = JAVA_DIR / "Auth.java"
    def patch_auth(s: str) -> str:
        ua = 'c.setRequestProperty("User-Agent", "TasmotaScanControl/" + BuildConfig.VERSION_NAME + " (Android)");'
        if 'setRequestProperty("Connection", "close")' not in s and ua in s:
            s = s.replace(
                ua,
                ua + '\n            c.setRequestProperty("Connection", "close");\n            c.setRequestProperty("Accept-Encoding", "identity");\n'
                '            if (url.startsWith("http://")) {\n'
                '                String rh = hostOf(url);\n'
                '                if (!rh.isEmpty()) c.setRequestProperty("Referer", "http://" + rh + "/");\n'
                '            }',
                1,
            )
        if "rawHttpGet(" not in s:
            s = s.replace(
                "String[] r = once(url, body, method, connectMs, readMs, known == null ? null : authHeader(known, method, url, pw, nextNc(host)), first);",
                "String firstAuth = known != null ? authHeader(known, method, url, pw, nextNc(host))\n"
                "                : (hasPw && url.contains(\"/pihole/\") ? authHeader(\"Basic\", method, url, pw, 0) : null);\n"
                "        String[] r = onceRetry(url, body, method, connectMs, readMs, firstAuth, first);",
                1,
            )
            s = s.replace(
                "return once(url, body, method, connectMs, readMs, hdr, null);",
                "return onceRetry(url, body, method, connectMs, readMs, hdr, null);",
                1,
            )
            s = s.replace(
                "private static String[] once(String url, String body, String method, int connectMs, int readMs, String auth, String[] out) throws Exception {",
                "private static String[] onceRetry(String url, String body, String method, int connectMs, int readMs, String auth, String[] out) throws Exception {\n"
                "        try { return once(url, body, method, connectMs, readMs, auth, out); }\n"
                "        catch (java.io.IOException e) {\n"
                "            if (\"GET\".equals(method) && url.startsWith(\"http://\")) {\n"
                "                return rawHttpGet(url, connectMs, readMs, auth, out);\n"
                "            }\n"
                "            try { Thread.sleep(150); } catch (InterruptedException ignored) { }\n"
                "            return once(url, body, method, connectMs, readMs, auth, out);\n"
                "        }\n"
                "    }\n\n"
                "    private static String[] rawHttpGet(String url, int connectMs, int readMs, String auth, String[] out) throws Exception {\n"
                "        URL u = new URL(url);\n"
                "        String host = u.getHost();\n"
                "        int port = u.getPort() > 0 ? u.getPort() : 80;\n"
                "        String path = u.getFile();\n"
                "        if (path == null || path.isEmpty()) path = \"/\";\n"
                "        String hostHdr = port == 80 ? host : (host + \":\" + port);\n"
                "        java.net.Socket s = new java.net.Socket();\n"
                "        try {\n"
                "            s.connect(new java.net.InetSocketAddress(host, port), connectMs);\n"
                "            s.setSoTimeout(readMs);\n"
                "            StringBuilder req = new StringBuilder();\n"
                "            req.append(\"GET \").append(path).append(\" HTTP/1.1\\r\\n\");\n"
                "            req.append(\"Host: \").append(hostHdr).append(\"\\r\\n\");\n"
                "            req.append(\"User-Agent: TasmotaScanControl/\").append(BuildConfig.VERSION_NAME).append(\" (Android)\\r\\n\");\n"
                "            req.append(\"Accept-Encoding: identity\\r\\n\");\n"
                "            req.append(\"Referer: http://\").append(hostHdr).append(\"/\\r\\n\");\n"
                "            if (auth != null) req.append(\"Authorization: \").append(auth).append(\"\\r\\n\");\n"
                "            req.append(\"Connection: close\\r\\n\\r\\n\");\n"
                "            java.io.OutputStream os = s.getOutputStream();\n"
                "            os.write(req.toString().getBytes(\"ISO-8859-1\"));\n"
                "            os.flush();\n"
                "            InputStream in = s.getInputStream();\n"
                "            ByteArrayOutputStream rawBuf = new ByteArrayOutputStream();\n"
                "            byte[] buf = new byte[4096];\n"
                "            int n;\n"
                "            while ((n = in.read(buf)) >= 0) {\n"
                "                if (n > 0) rawBuf.write(buf, 0, n);\n"
                "            }\n"
                "            byte[] raw = rawBuf.toByteArray();\n"
                "            if (raw.length == 0) {\n"
                "                throw new java.io.IOException(\"ESP32 closed connection with 0 bytes\");\n"
                "            }\n"
                "            int sep = -1;\n"
                "            for (int i = 0; i + 3 < raw.length; i++) {\n"
                "                if (raw[i] == '\\r' && raw[i + 1] == '\\n' && raw[i + 2] == '\\r' && raw[i + 3] == '\\n') {\n"
                "                    sep = i;\n"
                "                    break;\n"
                "                }\n"
                "            }\n"
                "            if (sep < 0) {\n"
                "                throw new java.io.IOException(\"Invalid HTTP response (\" + raw.length + \" bytes)\");\n"
                "            }\n"
                "            String hdrBlock = new String(raw, 0, sep, \"ISO-8859-1\");\n"
                "            byte[] bodyBytes = java.util.Arrays.copyOfRange(raw, sep + 4, raw.length);\n"
                "            String[] lines = hdrBlock.split(\"\\r\\n\");\n"
                "            String[] sp = lines[0].trim().split(\"\\\\s+\");\n"
                "            String code = sp.length >= 2 ? sp[1] : \"500\";\n"
                "            boolean chunked = false;\n"
                "            for (int i = 1; i < lines.length; i++) {\n"
                "                String ln = lines[i];\n"
                "                if (out != null && ln.regionMatches(true, 0, \"www-authenticate:\", 0, 17)) {\n"
                "                    out[2] = ln.substring(17).trim();\n"
                "                } else if (ln.regionMatches(true, 0, \"transfer-encoding:\", 0, 18)\n"
                "                        && ln.toLowerCase(Locale.ROOT).contains(\"chunked\")) {\n"
                "                    chunked = true;\n"
                "                }\n"
                "            }\n"
                "            if (chunked) bodyBytes = unchunk(bodyBytes);\n"
                "            return new String[]{code, new String(bodyBytes, \"UTF-8\")};\n"
                "        } finally {\n"
                "            try { s.close(); } catch (Exception ignored) { }\n"
                "        }\n"
                "    }\n\n"
                "    private static byte[] unchunk(byte[] data) {\n"
                "        ByteArrayOutputStream res = new ByteArrayOutputStream();\n"
                "        int pos = 0;\n"
                "        while (pos < data.length) {\n"
                "            int end = -1;\n"
                "            for (int i = pos; i + 1 < data.length; i++) {\n"
                "                if (data[i] == '\\r' && data[i + 1] == '\\n') { end = i; break; }\n"
                "            }\n"
                "            if (end < 0) break;\n"
                "            String szLine;\n"
                "            try { szLine = new String(data, pos, end - pos, \"ISO-8859-1\").trim(); }\n"
                "            catch (Exception e) { break; }\n"
                "            int semi = szLine.indexOf(';');\n"
                "            if (semi >= 0) szLine = szLine.substring(0, semi).trim();\n"
                "            int sz;\n"
                "            try { sz = Integer.parseInt(szLine, 16); } catch (Exception e) { break; }\n"
                "            if (sz <= 0) break;\n"
                "            pos = end + 2;\n"
                "            int take = Math.min(sz, data.length - pos);\n"
                "            if (take > 0) res.write(data, pos, take);\n"
                "            pos += sz + 2;\n"
                "        }\n"
                "        return res.toByteArray();\n"
                "    }\n\n"
                "    private static String[] once(String url, String body, String method, int connectMs, int readMs, String auth, String[] out) throws Exception {",
                1,
            )
        return s
    patch_file(auth_java, patch_auth)

    # 6. Optional JS syntax check when node is available
    if shutil.which("node"):
        subprocess.run(
            ["node", "--check", str(ASSETS / "pihole_ext.js")],
            check=True,
        )
        print("JS syntax check: OK")

    print("DenkIA overlay applied successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
