#!/usr/bin/env python3
"""Apply the isolated DenkIA Pi-hole overlay onto upstream plafond-led-app."""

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

    # 3. Side-by-side applicationId (keep namespace untouched for Java compilation)
    patch_file(GRADLE, lambda s: re.sub(
        r"applicationId\s+'nl\.dijkman\.plafondled'",
        f"applicationId '{NEW_PKG}'",
        s,
    ))

    # 4. App label + FileProvider authority + intent scheme collision avoidance
    patch_file(MANIFEST, lambda s: (
        re.sub(r'android:label="[^"]*"', 'android:label="DenkIA"', s, count=1)
        .replace(f"{OLD_PKG}.apk", f"{NEW_PKG}.apk")
    ))

    # 5. Java constants (provider authority + broadcast actions)
    for jf in JAVA_DIR.glob("*.java"):
        patch_file(jf, lambda s: (
            s.replace(f'"{OLD_PKG}.apk"', f'"{NEW_PKG}.apk"')
            .replace(f'"{OLD_PKG}.', f'"{NEW_PKG}.')
        ))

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
