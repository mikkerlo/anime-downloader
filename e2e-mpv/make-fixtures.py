"""Writes the two numbered episodes in e2e-mpv/fixtures (#835). Run it only to
change them; it needs ffmpeg with libx264. The files are committed, so that the
Windows job needs no ffmpeg.

Every frame carries its number three times, as 16 blocks behind a white one: at
the top and at the bottom of the picture (a torn frame differs), and in between
drawn by an ASS subtitle, which counts groups of six frames.
"""
import pathlib
import subprocess

FPS, FRAMES, GROUP = 24, 24 * 60, 6
HERE = pathlib.Path(__file__).parent / "fixtures"


def row(number):
    """64 grey pixels: a white guard at 12, then 16 bits of two pixels each."""
    pixels = bytearray(64)
    pixels[12] = pixels[13] = 255
    for bit in range(16):
        if number >> (15 - bit) & 1:
            pixels[16 + 2 * bit] = pixels[17 + 2 * bit] = 255
    return bytes(pixels)


def stamp(frame):
    # Half a frame early, so that rounding to 10 ms can't move it to the next one.
    cs = max(0, round((frame - 0.5) / FPS * 100))
    return f"{cs // 360000}:{cs // 6000 % 60:02}:{cs // 100 % 60:02}.{cs % 100:02}"


def subtitles():
    lines = [
        "[Script Info]", "ScriptType: v4.00+", "PlayResX: 640", "PlayResY: 360", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: D,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1", "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for group in range(FRAMES // GROUP):
        blocks = [(12, 14)] + [(16 + 2 * b, 18 + 2 * b) for b in range(16) if group >> (15 - b) & 1]
        shape = " ".join(f"m {a * 10} 0 l {b * 10} 0 l {b * 10} 40 l {a * 10} 40" for a, b in blocks)
        times = f"{stamp(group * GROUP)},{stamp((group + 1) * GROUP)}"
        for layer, colour, drawing in ((0, "&H000000&", "m 0 0 l 640 0 l 640 40 l 0 40"), (1, "&HFFFFFF&", shape)):
            lines.append(f"Dialogue: {layer},{times},D,,0,0,0,,{{\\an7\\pos(0,260)\\1c{colour}\\p1}}{drawing}")
    return "\n".join(lines) + "\n"


def main():
    HERE.mkdir(exist_ok=True)
    ass = HERE / "two.ass"
    ass.write_text(subtitles())
    frames = b"".join(row(n) * 2 for n in range(FRAMES))
    picture = (
        "[0:v]split[a][b];"
        "[a]crop=64:1:0:0,scale=640:40:flags=neighbor[t];[b]crop=64:1:0:1,scale=640:40:flags=neighbor[u];"
        "[1:v][t]overlay=0:20[x];[x][u]overlay=0:310:shortest=1,format=yuv420p[v]"
    )
    common = [
        "ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "64x2", "-r", str(FPS), "-i", "-",
        "-f", "lavfi", "-i", f"testsrc=s=640x360:r={FPS}", "-f", "lavfi", "-i", "sine=f=330:r=48000,volume=0.05",
        "-i", str(ass), "-filter_complex", picture, "-map", "[v]", "-map", "2:a",
    ]
    encode = ["-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-g", "96", "-c:a", "aac", "-b:a", "32k", "-shortest"]
    # The first has its subtitles inside, the second beside it.
    subprocess.run([*common, "-map", "3", *encode, "-c:s", "ass", str(HERE / "one.mkv")], input=frames, check=True)
    subprocess.run([*common, *encode, "-movflags", "+faststart", str(HERE / "two.mp4")], input=frames, check=True)


if __name__ == "__main__":
    main()
