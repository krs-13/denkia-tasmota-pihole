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

    # 5b. Avoid stale OkHttp keep-alive socket errors against Tasmota ESP32
    auth_java = JAVA_DIR / "Auth.java"
    def patch_auth(s: str) -> str:
        ua = 'c.setRequestProperty("User-Agent", "TasmotaScanControl/" + BuildConfig.VERSION_NAME + " (Android)");'
        if 'setRequestProperty("Connection", "close")' not in s and ua in s:
            s = s.replace(
                ua,
                ua + '\n            c.setRequestProperty("Connection", "close");\n            c.setRequestProperty("Accept-Encoding", "identity");',
                1,
            )
        if "onceRetry(" not in s:
            s = s.replace(
                "String[] r = once(url, body, method, connectMs, readMs, known == null ? null : authHeader(known, method, url, pw, nextNc(host)), first);",
                "String[] r = onceRetry(url, body, method, connectMs, readMs, known == null ? null : authHeader(known, method, url, pw, nextNc(host)), first);",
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
                "            try { Thread.sleep(150); } catch (InterruptedException ignored) { }\n"
                "            return once(url, body, method, connectMs, readMs, auth, out);\n"
                "        }\n"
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
