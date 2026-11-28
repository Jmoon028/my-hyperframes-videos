"""Generate narration audio + word timings with edge-tts.

Usage:
    python scripts/voiceover.py "Narration text" [out_prefix] [voice]

Writes <out_prefix>.mp3 and <out_prefix>_words.json (assets/narration by default).
"""
import asyncio
import json
import os
import sys

import edge_tts

DEFAULT_PREFIX = "assets/narration"
DEFAULT_VOICE = "en-PH-RosaNeural"


async def make_tts_with_timestamps(text, voice, out_prefix):
    os.makedirs(os.path.dirname(out_prefix) or ".", exist_ok=True)
    communicate = edge_tts.Communicate(text, voice)
    words = []
    with open(f"{out_prefix}.mp3", "wb") as audio_file:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                audio_file.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                start_sec = round(chunk["offset"] / 10_000_000, 3)
                dur_sec = round(chunk["duration"] / 10_000_000, 3)
                words.append({
                    "word": chunk["text"],
                    "start": start_sec,
                    "end": round(start_sec + dur_sec, 3),
                })
    with open(f"{out_prefix}_words.json", "w", encoding="utf-8") as f:
        json.dump(words, f, indent=2, ensure_ascii=False)
    return words


def main(argv):
    if len(argv) < 2 or not argv[1].strip():
        print(__doc__.strip())
        return 2
    text = argv[1]
    out_prefix = argv[2] if len(argv) > 2 else DEFAULT_PREFIX
    voice = argv[3] if len(argv) > 3 else DEFAULT_VOICE
    words = asyncio.run(make_tts_with_timestamps(text, voice, out_prefix))
    last = words[-1]["end"] if words else 0
    print(f"Generated {out_prefix}.mp3 + {out_prefix}_words.json ({len(words)} words, {last:.2f}s of speech)")
    if last and last < 30:
        print(f"Note: {last:.1f}s is under the 30s minimum the video must run; extend the script.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
