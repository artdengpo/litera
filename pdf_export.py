import html
import hashlib
import io
import math
import random
import re
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.utils import ImageReader
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    BaseDocTemplate,
    Flowable,
    Frame,
    NextPageTemplate,
    PageBreak,
    PageTemplate,
    Paragraph,
    Spacer,
)
from reportlab.platypus.tableofcontents import TableOfContents
from PIL import Image as PILImage, ImageDraw


ROOT = Path(__file__).resolve().parent
FONT_PATH = ROOT / "assets" / "fonts" / "NotoSerif.ttf"
SERIF_FONT = "LiteraNotoSerif"
PIL_FONT = FONT_PATH


def register_book_font():
    if not FONT_PATH.exists():
        raise RuntimeError("Не найден локальный шрифт PDF: assets/fonts/NotoSerif.ttf")
    if SERIF_FONT not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(TTFont(SERIF_FONT, str(FONT_PATH)))
        pdfmetrics.registerFontFamily(
            SERIF_FONT,
            normal=SERIF_FONT,
            bold=SERIF_FONT,
            italic=SERIF_FONT,
            boldItalic=SERIF_FONT,
        )


class TocTitle(Paragraph):
    def __init__(self, text, style, chapter_index):
        super().__init__(text, style)
        self.chapter_index = chapter_index


class BookDocument(BaseDocTemplate):
    def __init__(self, buffer, **kwargs):
        super().__init__(buffer, **kwargs)

    def afterFlowable(self, flowable):
        if isinstance(flowable, TocTitle):
            key = f"chapter-{flowable.chapter_index}"
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(flowable.getPlainText(), key, 0, False)
            self.notify("TOCEntry", (0, flowable.getPlainText(), self.page, key))


class DecorativeRule(Flowable):
    def __init__(self):
        super().__init__()
        self.width = 70 * mm
        self.height = 8 * mm
        self.hAlign = "CENTER"

    def draw(self):
        self.canv.saveState()
        self.canv.setStrokeColor(colors.HexColor("#B89A66"))
        self.canv.setLineWidth(0.7)
        self.canv.line(0, self.height / 2, self.width, self.height / 2)
        self.canv.restoreState()


def _draw_page(canvas, document):
    canvas.saveState()
    if document.page > 1:
        canvas.setStrokeColor(colors.HexColor("#D8D0C2"))
        canvas.setLineWidth(0.5)
        canvas.line(28 * mm, 18 * mm, A4[0] - 22 * mm, 18 * mm)
        canvas.setFont(SERIF_FONT, 9)
        canvas.setFillColor(colors.HexColor("#77716A"))
        canvas.drawCentredString(A4[0] / 2, 11 * mm, str(document.page))
    canvas.restoreState()


def _cover_palette(genre, theme="genre"):
    themes = {
        "classic": ("#EFE5D2", "#C7A875", "#4C3928"),
        "monochrome": ("#181818", "#444444", "#F0F0F0"),
    }
    if theme in themes:
        return themes[theme]
    palettes = {
        "романтика": ("#19040F", "#7D3D51", "#D99AAD"),
        "фэнтези": ("#07121F", "#365C78", "#C6B783"),
        "мистика и хоррор": ("#100610", "#633044", "#D092A5"),
        "детектив": ("#071417", "#315C60", "#C6AA73"),
        "приключения": ("#08150F", "#41624D", "#D3B978"),
        "драма": ("#110D17", "#65516C", "#D2B6BB"),
    }
    return palettes.get(str(genre).lower(), ("#0D0B17", "#45415F", "#C9B6D7"))


def make_cover_background(genre, title, theme="genre"):
    width, height = 900, 1273
    base, glow, accent = _cover_palette(genre, theme)
    base_rgb = tuple(int(base[i:i + 2], 16) for i in (1, 3, 5))
    glow_rgb = tuple(int(glow[i:i + 2], 16) for i in (1, 3, 5))
    accent_rgb = tuple(int(accent[i:i + 2], 16) for i in (1, 3, 5))

    image = PILImage.new("RGB", (width, height), base_rgb)
    glow_layer = PILImage.new("RGBA", (width, height), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glow_layer)
    focal = (width // 2, int(height * 0.39))
    for step in range(72, 0, -1):
        radius_x = int(width * step / 72 * 0.53)
        radius_y = int(height * step / 72 * 0.39)
        alpha = int(62 * (1 - step / 72) ** 2)
        glow_draw.ellipse(
            (focal[0] - radius_x, focal[1] - radius_y,
             focal[0] + radius_x, focal[1] + radius_y),
            fill=(*glow_rgb, alpha),
        )
    image = PILImage.alpha_composite(image.convert("RGBA"), glow_layer)

    line_layer = PILImage.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(line_layer)
    line_color = (*accent_rgb, 62)
    draw.rectangle((54, 54, width - 54, height - 54), outline=(*accent_rgb, 100), width=1)
    draw.rectangle((68, 68, width - 68, height - 68), outline=(*accent_rgb, 70), width=1)

    seed = int.from_bytes(hashlib.sha256(f"{genre}|{title}".encode("utf-8")).digest()[:8], "big")
    rng = random.Random(seed)
    edge_points = []
    for x in range(82, width - 82, 72):
        edge_points.extend([
            (x + rng.randint(-22, 22), rng.randint(70, 165)),
            (x + rng.randint(-22, 22), height - rng.randint(70, 165)),
        ])
    for y in range(150, height - 150, 78):
        edge_points.extend([
            (rng.randint(65, 145), y + rng.randint(-28, 28)),
            (width - rng.randint(65, 145), y + rng.randint(-28, 28)),
        ])
    rng.shuffle(edge_points)

    for point in edge_points:
        draw.line((focal, point), fill=line_color, width=1)

    shard_rings = []
    for index in range(19):
        angle = (2 * math.pi * index / 19) + rng.uniform(-0.09, 0.09)
        radius_x = rng.randint(105, 225)
        radius_y = rng.randint(95, 195)
        shard_rings.append((
            focal[0] + int(radius_x * math.cos(angle)),
            focal[1] + int(radius_y * math.sin(angle)),
        ))
    for index, point in enumerate(shard_rings):
        draw.line((point, shard_rings[(index + 1) % len(shard_rings)]), fill=(*accent_rgb, 48), width=1)
        if index % 2 == 0:
            draw.line((point, edge_points[(index * 3) % len(edge_points)]), fill=(*accent_rgb, 43), width=1)

    return PILImage.alpha_composite(image, line_layer).convert("RGB")


class CoverArtwork(Flowable):
    def __init__(self, title, author, genre, theme="genre"):
        super().__init__()
        self.width, self.height = A4
        self.title = title
        self.author = author
        self.genre = genre
        self.background = make_cover_background(genre, title, theme)
        self.accent = colors.HexColor(_cover_palette(genre, theme)[2])
        self.title_color = colors.HexColor("#302A24" if theme == "classic" else "#F8EDF0")

    def _draw_tracked_centered(self, text, y, font_size, tracking, color):
        canvas = self.canv
        text = str(text)
        text_width = pdfmetrics.stringWidth(text, SERIF_FONT, font_size)
        total_width = text_width + max(0, len(text) - 1) * tracking
        canvas.saveState()
        canvas.setFillColor(color)
        canvas.setFont(SERIF_FONT, font_size)
        text_object = canvas.beginText((self.width - total_width) / 2, y)
        text_object.setCharSpace(tracking)
        text_object.textLine(text)
        canvas.drawText(text_object)
        canvas.restoreState()

    def _title_lines(self):
        words = self.title.split()
        max_width = self.width - 48 * mm

        def wrap(text, font_size):
            lines = []
            current = ""
            for word in text.split():
                candidate = f"{current} {word}".strip()
                if pdfmetrics.stringWidth(candidate, SERIF_FONT, font_size) <= max_width:
                    current = candidate
                    continue
                if current:
                    lines.append(current)
                while pdfmetrics.stringWidth(word, SERIF_FONT, font_size) > max_width and font_size > 22:
                    font_size -= 1
                current = word
            if current:
                lines.append(current)
            return [(line, font_size, "italic") for line in lines]

        if len(words) > 1:
            first = words[0].upper()
            if pdfmetrics.stringWidth(first, SERIF_FONT, 56) <= max_width:
                return [(first, 56, "bold"), *wrap(" ".join(words[1:]), 49)]
        return [(line.upper(), size, "bold") for line, size, _ in wrap(self.title, 52)]

    def draw(self):
        canvas = self.canv
        canvas.saveState()
        canvas.drawImage(
            ImageReader(self.background),
            0, 0,
            width=self.width,
            height=self.height,
            preserveAspectRatio=False,
        )

        base_y = self.height * 0.27
        title_lines = self._title_lines()
        leading = 48
        base_y += (len(title_lines) - 1) * leading / 2
        title_color = self.title_color
        for index, (line, font_size, style) in enumerate(title_lines):
            y = base_y - index * leading
            text_width = pdfmetrics.stringWidth(line, SERIF_FONT, font_size)
            canvas.saveState()
            canvas.setFillColor(title_color)
            canvas.setFont(SERIF_FONT, font_size)
            if style == "bold":
                canvas.setStrokeColor(title_color)
                canvas.setLineWidth(0.45)
                text = canvas.beginText((self.width - text_width) / 2, y)
                text.setTextRenderMode(2)
                text.textLine(line)
                canvas.drawText(text)
            else:
                canvas.translate(self.width / 2, y)
                canvas.transform(1, 0, 0.18, 1, 0, 0)
                canvas.drawCentredString(0, 0, line)
            canvas.restoreState()

        divider_y = self.height * 0.195
        canvas.setStrokeColor(self.accent)
        canvas.setFillColor(self.accent)
        canvas.setLineWidth(0.65)
        canvas.line(self.width * 0.31, divider_y, self.width * 0.69, divider_y)
        canvas.circle(self.width / 2, divider_y, 2.2, stroke=0, fill=1)
        self._draw_tracked_centered(
            self.genre.upper(),
            self.height * 0.885,
            8,
            3.2,
            self.accent,
        )
        self._draw_tracked_centered(
            self.author.upper(),
            self.height * 0.075,
            10,
            4,
            self.accent,
        )
        canvas.restoreState()


def _paragraphs_for_text(text, style):
    blocks = re.split(r"\n\s*\n", str(text or "").strip())
    return [
        Paragraph(html.escape(block).replace("\n", "<br/>"), style)
        for block in blocks
        if block.strip()
    ]


def make_book_pdf(book):
    register_book_font()
    title = str(book.get("title") or "Без названия")[:200]
    author = str(book.get("author") or "Автор")[:120]
    pdf_theme = str(book.get("pdfTheme") or "genre")
    if pdf_theme not in {"genre", "classic", "monochrome"}:
        raise ValueError("Неизвестная тема PDF.")
    contents_title = "Contents" if book.get("language") == "en" else "Содержание"
    chapters = book.get("chapters")
    if not isinstance(chapters, list):
        raise ValueError("В книге нет списка глав.")
    chapters = [
        chapter for chapter in chapters
        if isinstance(chapter, dict) and str(chapter.get("text", "")).strip()
    ]
    if not chapters:
        raise ValueError("Сначала напишите хотя бы одну главу.")
    if len(chapters) > 40:
        raise ValueError("В одном PDF можно экспортировать не более 40 глав.")

    page_width, page_height = A4
    buffer = io.BytesIO()
    doc = BookDocument(
        buffer,
        pagesize=A4,
        leftMargin=28 * mm,
        rightMargin=22 * mm,
        topMargin=23 * mm,
        bottomMargin=25 * mm,
        title=title,
        author=author,
    )
    frame = Frame(
        doc.leftMargin,
        doc.bottomMargin,
        page_width - doc.leftMargin - doc.rightMargin,
        page_height - doc.topMargin - doc.bottomMargin,
        id="book-body",
        leftPadding=0,
        rightPadding=0,
        topPadding=0,
        bottomPadding=0,
    )
    cover_frame = Frame(
        0,
        0,
        page_width,
        page_height,
        id="cover",
        leftPadding=0,
        rightPadding=0,
        topPadding=0,
        bottomPadding=0,
    )
    doc.addPageTemplates([
        PageTemplate(id="cover", frames=[cover_frame]),
        PageTemplate(id="book", frames=[frame], onPage=_draw_page),
    ])

    title_style = ParagraphStyle(
        "BookTitle", fontName=SERIF_FONT, fontSize=28, leading=36,
        alignment=TA_CENTER, textColor=colors.HexColor("#302A24"), spaceAfter=18,
    )
    author_style = ParagraphStyle(
        "BookAuthor", fontName=SERIF_FONT, fontSize=14, leading=20,
        alignment=TA_CENTER, textColor=colors.HexColor("#716657"),
    )
    section_style = ParagraphStyle(
        "SectionTitle", fontName=SERIF_FONT, fontSize=20, leading=27,
        alignment=TA_CENTER, textColor=colors.HexColor("#302A24"), spaceAfter=18,
    )
    chapter_style = ParagraphStyle(
        "ChapterTitle", fontName=SERIF_FONT, fontSize=19, leading=26,
        alignment=TA_CENTER, textColor=colors.HexColor("#302A24"),
        spaceAfter=24, keepWithNext=True,
    )
    body_style = ParagraphStyle(
        "BookBody", fontName=SERIF_FONT, fontSize=11, leading=16,
        alignment=TA_JUSTIFY, firstLineIndent=7 * mm, spaceAfter=7,
        textColor=colors.HexColor("#25221E"), allowWidows=0, allowOrphans=0,
    )
    toc_style = ParagraphStyle(
        "TOCChapter", fontName=SERIF_FONT, fontSize=11, leading=18,
        leftIndent=0, firstLineIndent=0, textColor=colors.HexColor("#302A24"),
    )
    toc = TableOfContents()
    toc.levelStyles = [toc_style]
    toc.dotsMinLevel = 0

    cover = CoverArtwork(
        title,
        author,
        str(book.get("genre") or "Другое"),
        pdf_theme,
    )
    story = [
        cover,
        NextPageTemplate("book"),
        PageBreak(),
        Paragraph(contents_title, section_style),
        Spacer(1, 6 * mm),
        toc,
    ]
    story.append(PageBreak())

    for index, chapter in enumerate(chapters, start=1):
        chapter_title = str(chapter.get("title") or f"Глава {index}")[:200]
        story.append(TocTitle(html.escape(chapter_title), chapter_style, index))
        story.extend(_paragraphs_for_text(chapter.get("text"), body_style))
        if index < len(chapters):
            story.append(PageBreak())

    doc.multiBuild(story)
    return buffer.getvalue()
