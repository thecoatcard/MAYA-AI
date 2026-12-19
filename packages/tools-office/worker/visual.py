"""Rendering checks. Never open user files in an interactive Office application."""
from pathlib import Path
import io
import os
import textwrap


def inspect_pdf(path):
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(str(path)) as doc:
        for number in range(len(doc)):
            page = doc[number]
            w, h = page.get_size()
            if min(w, h) <= 0:
                raise ValueError("Invalid page dimensions")
            bitmap = page.render(scale=640 / max(w, h))
            image = bitmap.to_pil().convert("L")
            if image.getextrema()[0] > 245:
                raise ValueError(f"Blank rendered page {number + 1}")
            text = page.get_textpage()
            for i in range(text.count_chars()):
                left, bottom, right, top = text.get_charbox(i)
                if left < -1 or bottom < -1 or right > w+1 or top > h+1:
                    raise ValueError(f"Text outside page {number + 1}")
            text.close()
            bitmap.close()
            page.close()
        return len(doc)


def redesigned(source, out, color):
    """Keep original vector content, images and fonts inside a new page frame."""
    from pypdf import PdfReader, PdfWriter, Transformation
    from reportlab.pdfgen.canvas import Canvas
    from reportlab.lib.colors import HexColor
    reader = PdfWriter(clone_from=str(source))
    writer = PdfWriter()
    for i, page in enumerate(reader.pages):
        if page.rotation:
            page.transfer_rotation_to_content()
        w, h = float(page.mediabox.width), float(page.mediabox.height)
        stream = io.BytesIO()
        canvas = Canvas(stream, pagesize=(w,h))
        canvas.setFillColor(HexColor("#"+color))
        canvas.rect(0,h*.98,w,h*.02,stroke=0,fill=1)
        canvas.setFont("Helvetica",10)
        canvas.drawRightString(.96*w,.025*h,str(i+1))
        canvas.save()
        frame = writer.add_page(PdfReader(stream).pages[0])
        transform = Transformation().translate(-float(page.mediabox.left),-float(page.mediabox.bottom)).scale(.92).translate(w*.04,h*.05)
        frame.merge_transformed_page(page,transform)
    writer.write(str(out))
    return "pypdf",len(writer.pages)


def font_at(size):
    from PIL import ImageFont
    for name in ("arial.ttf","DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name,size)
        except OSError:
            pass
    return ImageFont.load_default(size=size)


def fitted_lines(text, width, height, size):
    for pts in (size,round(size*.9),round(size*.8)):
        font=font_at(pts)
        lines=[]
        for paragraph in text.split("\n"):
            line=""
            for word in paragraph.split():
                if font.getlength(word)>width:
                    line=None
                    break
                candidate=(line+" "+word).strip()
                if font.getlength(candidate)>width:
                    lines.append(line)
                    line=word
                else:
                    line=candidate
            if line is None:
                break
            lines.append(line)
        else:
            if len(lines)*pts*1.32 <= height:
                return pts,lines
    raise ValueError("Possible slide overflow. Split or shorten the slide.")


def slide_preview(path, out, index):
    from pptx import Presentation
    from PIL import Image, ImageDraw
    deck=Presentation(str(path))
    slide=deck.slides[index-1]
    ratio=1024/deck.slide_width
    image=Image.new("RGB",(1024,int(deck.slide_height*ratio)),"white")
    draw=ImageDraw.Draw(image)
    for shape in slide.shapes:
        if shape.shape_type==13:
            with Image.open(io.BytesIO(shape.image.blob)) as pic:
                pic.thumbnail((max(1,int(shape.width*ratio)),max(1,int(shape.height*ratio))))
                image.paste(pic,(int(shape.left*ratio),int(shape.top*ratio)))
        if not shape.has_text_frame or not shape.text:
            continue
        x,y=int(shape.left*ratio)+6,int(shape.top*ratio)+4
        for para in shape.text_frame.paragraphs:
            pts=para.font.size.pt if para.font.size else 18
            size=max(8,min(120,int(pts*12700*ratio)))
            font=font_at(size)
            words=para.text.split()
            line=""
            for token in words:
                if line and font.getlength(line+" "+token)>shape.width*ratio-15:
                    draw.text((x,y),line,font=font,fill="#173653")
                    y+=round(size*1.25)
                    line=""
                line=(line+" "+token).strip()
            draw.text((x,y),line,font=font,fill="#173653")
            y+=round(size*1.25)
    image.save(out,format="PNG")
    return len(deck.slides)
