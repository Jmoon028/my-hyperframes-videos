"""Media helpers: Pexels B-roll download and voice + BGM mixing.

Usage:
    PEXELS_API_KEY=... python scripts/media_helper.py broll "gold coins falling" [portrait] [out_path]
    python scripts/media_helper.py mix assets/narration.mp3 assets/bgm.mp3 [out.mp3]
"""
import os
import subprocess
import sys

import requests

PEXELS_SEARCH = "https://api.pexels.com/v1/videos/search"


def fetch_pexels_video(query, orientation="portrait", out_path="assets/broll.mp4"):
    api_key = os.getenv("PEXELS_API_KEY")
    if not api_key:
        print("No PEXELS_API_KEY set; skipping stock B-roll download.")
        return False
    try:
        r = requests.get(
            PEXELS_SEARCH,
            headers={"Authorization": api_key},
            params={"query": query, "orientation": orientation, "per_page": 3},
            timeout=15,
        )
    except requests.RequestException as exc:
        print("Pexels request failed:", exc)
        return False
    if r.status_code != 200:
        print("Pexels API error:", r.status_code)
        return False
    videos = r.json().get("videos", [])
    if not videos:
        print(f"No Pexels results for {query!r}.")
        return False

    files = sorted(
        (f for f in videos[0].get("video_files", []) if f.get("link")),
        key=lambda f: abs((f.get("width") or 0) - 1080),
    )
    if not files:
        print("Pexels result has no downloadable file.")
        return False

    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    try:
        with requests.get(files[0]["link"], stream=True, timeout=30) as vid:
            vid.raise_for_status()
            with open(out_path, "wb") as f:
                for chunk in vid.iter_content(8192):
                    f.write(chunk)
    except (requests.RequestException, OSError) as exc:
        print("Download failed:", exc)
        return False
    print(f"Downloaded B-roll to {out_path}")
    return True


def mix_bgm(voice_mp3, bgm_mp3, out_mp3="assets/mixed_audio.mp3", bgm_vol=0.14):
    if not os.path.exists(voice_mp3):
        print(f"Missing voice track: {voice_mp3}")
        return voice_mp3
    if not os.path.exists(bgm_mp3):
        return voice_mp3
    cmd = [
        "ffmpeg", "-y", "-i", voice_mp3, "-stream_loop", "-1", "-i", bgm_mp3,
        "-filter_complex",
        f"[1:a]volume={bgm_vol}[bg];[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2[out]",
        "-map", "[out]", "-c:a", "libmp3lame", "-q:a", "4", out_mp3,
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(f"Mixed voice + BGM into {out_mp3}")
    return out_mp3


def main(argv):
    action = argv[1] if len(argv) > 1 else ""
    if action == "broll" and len(argv) > 2:
        orientation = argv[3] if len(argv) > 3 else "portrait"
        out_path = argv[4] if len(argv) > 4 else "assets/broll.mp4"
        return 0 if fetch_pexels_video(argv[2], orientation, out_path) else 1
    if action == "mix" and len(argv) > 3:
        out_mp3 = argv[4] if len(argv) > 4 else "assets/mixed_audio.mp3"
        mix_bgm(argv[2], argv[3], out_mp3)
        return 0
    print(__doc__.strip())
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
