"""Check the local toolchain this repo needs (edge-tts, ffmpeg, gh, local GSAP)."""
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

checks = {
    "node": shutil.which("node"),
    "ffmpeg": shutil.which("ffmpeg"),
    "ffprobe": shutil.which("ffprobe"),
    "gh": shutil.which("gh"),
}
for pkg in ["edge_tts", "PIL", "requests"]:
    try:
        __import__(pkg)
        checks[pkg] = "ok"
    except ImportError:
        checks[pkg] = None

# AGENTS.md: animations must load GSAP from a local copy, never a CDN.
gsap = os.path.join(ROOT, "assets", "vendor", "gsap.min.js")
checks["assets/vendor/gsap.min.js"] = gsap if os.path.isfile(gsap) else None

# AGENTS.md: the 3D modes use the bundled Three.js build, also never a CDN.
three = os.path.join(ROOT, "assets", "vendor", "three.min.js")
checks["assets/vendor/three.min.js"] = three if os.path.isfile(three) else None

missing = [k for k, v in checks.items() if not v]
if missing:
    print("MISSING:", ", ".join(missing))
    sys.exit(1)
print("ALL SYSTEMS READY:", checks)
