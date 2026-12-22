"""Generate the public brand assets from the approved root logo."""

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


def main():
    for name, content in assets():
        (ROOT / name).write_bytes(content)


if __name__ == "__main__":
    main()
