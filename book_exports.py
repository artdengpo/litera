import io
import re
import zipfile
from datetime import datetime, timezone
from xml.sax.saxutils import escape


MAX_CHAPTERS = 40
MAX_BOOK_TEXT = 2_000_000


def _xml_text(value, limit):
    text = str(value or "")[:limit]
    return escape("".join(char for char in text if char in "\t\n\r" or ord(char) >= 32))


def _book_parts(book):
    if not isinstance(book, dict):
        raise ValueError("В запросе нет книги.")
    chapters = book.get("chapters")
    if not isinstance(chapters, list) or not chapters:
        raise ValueError("В книге нет глав для экспорта.")
    if len(chapters) > MAX_CHAPTERS or any(not isinstance(chapter, dict) for chapter in chapters):
        raise ValueError(f"В одном файле можно экспортировать не более {MAX_CHAPTERS} глав.")
    total = sum(len(str(chapter.get("text") or "")) for chapter in chapters)
    if total > MAX_BOOK_TEXT:
        raise ValueError("Текст книги слишком большой для экспорта (максимум 2 МБ).")
    return chapters


def _paragraphs(text):
    blocks = re.split(r"\n\s*\n", str(text or "").strip())
    return "".join(
        f"<p>{_xml_text(block, MAX_BOOK_TEXT).replace(chr(10), '<br/>')}</p>"
        for block in blocks if block.strip()
    )


def make_epub(book):
    chapters = _book_parts(book)
    title = _xml_text(book.get("title") or "Без названия", 200)
    author = _xml_text(book.get("author") or "Автор", 120)
    language = "en" if book.get("language") == "en" else "ru"
    chapter_files = []
    for index, chapter in enumerate(chapters, start=1):
        chapter_title = _xml_text(chapter.get("title") or f"Глава {index}", 200)
        name = f"chapter-{index}.xhtml"
        chapter_files.append((index, chapter_title, name, chapter))

    nav_items = "".join(
        f'<li><a href="{name}">{chapter_title}</a></li>'
        for _, chapter_title, name, _ in chapter_files
    )
    manifest_items = "".join(
        f'<item id="chapter-{index}" href="{name}" media-type="application/xhtml+xml"/>'
        for index, _, name, _ in chapter_files
    )
    spine_items = "".join(f'<itemref idref="chapter-{index}"/>' for index, _, _, _ in chapter_files)
    identifier = "urn:litera:book:" + str(book.get("id") or "export")[:120]
    modified = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    package = f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="{language}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">{_xml_text(identifier, 180)}</dc:identifier>
    <dc:title>{title}</dc:title><dc:creator>{author}</dc:creator><dc:language>{language}</dc:language>
    <meta property="dcterms:modified">{modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="style" href="style.css" media-type="text/css"/>
    {manifest_items}
  </manifest>
  <spine>{spine_items}</spine>
</package>"""
    nav = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="{language}">
  <head><title>Содержание</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
  <body><nav epub:type="toc" id="toc"><h1>Содержание</h1><ol>{nav_items}</ol></nav></body>
</html>"""
    stylesheet = "body { line-height: 1.6; } p { text-indent: 1.2em; } h1 { text-align: center; }"

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        archive.writestr("META-INF/container.xml", """<?xml version="1.0" encoding="UTF-8"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>""")
        archive.writestr("EPUB/package.opf", package)
        archive.writestr("EPUB/nav.xhtml", nav)
        archive.writestr("EPUB/style.css", stylesheet)
        for index, chapter_title, name, chapter in chapter_files:
            page = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="{language}">
  <head><title>{chapter_title}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
  <body><h1>{chapter_title}</h1>{_paragraphs(chapter.get("text"))}</body>
</html>"""
            archive.writestr(f"EPUB/{name}", page)
    return buffer.getvalue()


def make_docx(book):
    chapters = _book_parts(book)
    title = _xml_text(book.get("title") or "Без названия", 200)
    author = _xml_text(book.get("author") or "Автор", 120)

    body = [
        f'<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>{title}</w:t></w:r></w:p>',
        f'<w:p><w:r><w:t>{author}</w:t></w:r></w:p>',
    ]
    for index, chapter in enumerate(chapters, start=1):
        chapter_title = _xml_text(chapter.get("title") or f"Глава {index}", 200)
        body.append(f'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>{chapter_title}</w:t></w:r></w:p>')
        for block in re.split(r"\n\s*\n", str(chapter.get("text") or "").strip()):
            if block.strip():
                body.append(f'<w:p><w:r><w:t xml:space="preserve">{_xml_text(block, MAX_BOOK_TEXT).replace(chr(10), " ")}</w:t></w:r></w:p>')
    document = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>{''.join(body)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body>
</w:document>"""
    styles = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:pageBreakBefore/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
</w:styles>"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>""")
        archive.writestr("_rels/.rels", """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>""")
        archive.writestr("word/document.xml", document)
        archive.writestr("word/styles.xml", styles)
        archive.writestr("word/_rels/document.xml.rels", """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>""")
    return buffer.getvalue()
