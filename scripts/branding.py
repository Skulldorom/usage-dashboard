"""Generate or verify the public brand assets from the approved root logo."""

import argparse
import base64
import io
from pathlib import Path
import xml.etree.ElementTree as ET

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ("frontend/public", "docs/public", "site")


def png_bytes(image):
    stream = io.BytesIO()
    image.save(stream, format="PNG", optimize=True)
    return stream.getvalue()


def assets():
    logo = ET.parse(ROOT / "logo.svg").getroot()
    embedded = logo.find("{http://www.w3.org/2000/svg}image")
    data = embedded.attrib["{http://www.w3.org/1999/xlink}href"]
    original = Image.open(io.BytesIO(base64.b64decode(data.split(",", 1)[1])))

    def resize(size):
        return original.resize((size, size), Image.Resampling.LANCZOS)

    mark = base64.b64encode(png_bytes(resize(192))).decode("ascii")
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" '
        'role="img" aria-label="Usage Dashboard logo">'
        f'<image width="192" height="192" href="data:image/png;base64,{mark}"/></svg>\n'
    ).encode()
    card = Image.new("RGB", (1200, 630), "#110a20")
    card.paste(resize(240), (480, 76), resize(240))
    draw = ImageDraw.Draw(card)
    draw.text((600, 388), "Usage Dashboard", anchor="mm", font=ImageFont.load_default(size=64), fill="#f7efff")
    draw.text(
        (600, 470),
        "Self-hosted provider usage and quotas",
        anchor="mm",
        font=ImageFont.load_default(size=32),
        fill="#dfbaff",
    )
    yield "site/social-card.png", png_bytes(card)
    for public in PUBLIC:
        yield f"{public}/logo.svg", svg
        for size in (16, 32, 180):
            yield f"{public}/icon-{size}.png", png_bytes(resize(size))


def missing_references():
    page_assets = ("logo.svg", "icon-16.png", "icon-32.png", "icon-180.png")
    pages = {
        "frontend/index.html": page_assets,
        "docs/.vitepress/config.mts": ("logo.svg", "icon-${size}.png", "icon-180.png", "social-card.png"),
        "site/index.html": (*page_assets, "social-card.png", "brand.css"),
        "site/extension.html": (*page_assets, "social-card.png", "brand.css"),
        "site/extension-privacy.html": (*page_assets, "brand.css"),
        "README.md": ("docs/public/icon-180.png",),
    }
    return [
        f"{page} → {asset}"
        for page, names in pages.items()
        for asset in names
        if asset not in (ROOT / page).read_text(encoding="utf-8")
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    stale = []
    for name, expected in assets():
        path = ROOT / name
        if not args.check:
            path.write_bytes(expected)
        elif not path.is_file() or path.read_bytes() != expected:
            stale.append(name)
    if args.check and (missing := missing_references()):
        parser.exit(1, "Missing brand references: " + ", ".join(missing) + "\n")
    if stale:
        parser.exit(1, "Regenerate brand assets with scripts/branding.py: " + ", ".join(stale) + "\n")


if __name__ == "__main__":
    main()
