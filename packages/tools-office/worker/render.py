"""One request per isolated process. The parent owns all workspace paths."""
import csv, hashlib, io, json, os, re, sys, zipfile
from html import escape
from pathlib import Path, PureWindowsPath

if not getattr(sys,"frozen",False):
    sys.path.insert(0,str(Path(__file__).resolve().parent))
from visual import fitted_lines, inspect_pdf, redesigned, slide_preview

def check(ok, message):
    if not ok:
        raise ValueError(message)

def grid(rows):
    check(rows and rows[0] and all(len(r)==len(rows[0]) for r in rows), "Invalid table shape")
    return rows

def pdf(spec, out):
    from pypdf import PdfReader
    pages = spec["pages"]
    color = spec["accent"]
    sections = []
    for p in pages:
        table = ""
        if p.get("table"):
            table = "<table>" + "".join("<tr>"+"".join(f"<td>{escape(c)}</td>" for c in r)+"</tr>" for r in grid(p["table"]))+"</table>"
        sections.append(f'<section><h1>{escape(p["title"])}</h1><div>{escape(p["body"])}</div>{table}</section>')
    html = """<!doctype html><meta charset=utf-8><style>
    @page{size:A4;margin:20mm}body{font:12pt/1.55 Arial,"Nirmala UI",sans-serif;color:#182835}
    section+section{break-before:page}h1{color:#ACCENT;font-size:24pt;line-height:1.15}
    div,h1,td{white-space:pre-wrap;overflow-wrap:anywhere}table{width:100%;table-layout:fixed;border-collapse:collapse;margin-top:16px}
    tr:first-child{background:#ACCENT;color:white}tr{break-inside:avoid}td{padding:6px;border:1px solid #ccc}</style>""".replace("ACCENT", color)+"".join(sections)
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as api:
            browser = api.chromium.launch()
            page = browser.new_page(java_script_enabled=False)
            page.set_content(html)
            for scale in (1.0, 0.94, 0.88):
                page.pdf(path=str(out), print_background=True, prefer_css_page_size=True, scale=scale)
                if not spec.get("expected") or len(PdfReader(out).pages)<=spec["expected"]:
                    break
            browser.close()
        engine = "chromium"
    except Exception as error:
        check(html.isascii(), f"Unicode requires Chromium: {str(error)[:180]}")
        from reportlab.platypus import SimpleDocTemplate, Paragraph, PageBreak, Table
        from reportlab.lib.styles import getSampleStyleSheet
        styles = getSampleStyleSheet()
        flow = []
        for p in pages:
            if flow:
                flow.append(PageBreak())
            flow.extend([Paragraph(escape(p["title"]), styles["Heading1"]), Paragraph(escape(p["body"]).replace("\n","<br/>"), styles["BodyText"])])
            if p.get("table"):
                flow.append(Table([[Paragraph(escape(c), styles["BodyText"]) for c in r] for r in p["table"]],colWidths=[440/len(p["table"][0])]*len(p["table"][0])))
        SimpleDocTemplate(str(out)).build(flow)
        engine = "reportlab"
    return engine, len(PdfReader(out).pages)

def office(f,s,out):
    if f=="pdf":
        return pdf(s,out)
    if f=="docx":
        from docx import Document
        from docx.shared import RGBColor
        doc=Document()
        for i,p in enumerate(s["pages"]):
            if i:
                doc.add_page_break()
            doc.add_heading(p["title"],1).runs[0].font.color.rgb=RGBColor.from_string(s["accent"])
            doc.add_paragraph(p["body"])
            if p.get("table"):
                rows=grid(p["table"])
                t=doc.add_table(rows=len(rows),cols=len(rows[0]))
                t.style="Table Grid"
                for row,data in zip(t.rows,rows):
                    for cell,value in zip(row.cells,data):
                        cell.text=value
        doc.save(out)
        check(Document(out).paragraphs,"Empty Word file")
        return "python-docx",None
    if f=="pptx":
        from pptx import Presentation
        from pptx.util import Pt
        from pptx.dml.color import RGBColor
        deck=Presentation()
        for p in s["pages"]:
            check(not p.get("table"),"Use create_pptx for table layouts")
            slide=deck.slides.add_slide(deck.slide_layouts[1])
            for shape,key,size in [(slide.shapes.title,"title",30),(slide.placeholders[1],"body",20)]:
                size,_=fitted_lines(p[key],shape.width.pt-42,shape.height.pt-10,size)
                shape.text_frame.word_wrap=True
                shape.text=p[key]
                for para in shape.text_frame.paragraphs:
                    para.font.size=Pt(size)
                    if key=="title":
                        para.font.color.rgb=RGBColor.from_string(s["accent"])
        deck.save(out)
        return "python-pptx",len(Presentation(out).slides)
    from openpyxl import Workbook,load_workbook
    from openpyxl.styles import Font,PatternFill
    book=Workbook()
    book.remove(book.active)
    for data in s["sheets"]:
        name=data["name"]
        check(len(name)<=31 and name.lower() not in [n.lower() for n in book.sheetnames],"Invalid or duplicate sheet")
        sheet=book.create_sheet(name)
        for row in grid(data["rows"]):
            check(all(not isinstance(v,str) or len(v)<=32767 for v in row),"Cell too long")
            sheet.append(row)
        sheet.freeze_panes="A2"
        for cell in sheet[1]:
            cell.font=Font(bold=True,color="FFFFFF")
            cell.fill=PatternFill("solid",fgColor=s["accent"])
        for row in sheet:
            for cell in row:
                if cell.data_type=="f":
                    check(not re.search(r"(?i)#REF!|\[|\||https?:|WEBSERVICE|HYPERLINK|RTD\(",cell.value),"Invalid or external formula")
    book.save(out)
    return "openpyxl",sum(sh.max_row for sh in load_workbook(out))

def render(s,out):
    check(s["version"]==1 and re.fullmatch("[0-9A-Fa-f]{6}",s["accent"]),"Invalid spec")
    f=s["format"]
    engine,count="utf8",None
    if s.get("source") and f=="docx":
        from pypdf import PdfReader
        pages=PdfReader("input").pages
        s["pages"]=[dict(title=f"Page {i+1}",body=re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "\ufffd", p.extract_text())) for i,p in enumerate(pages)]
        check(pages and all(p["body"].strip() for p in s["pages"]),"Source needs OCR")
    if f=="preview":
        with zipfile.ZipFile("input") as archive:
            check(sum(i.file_size for i in archive.infolist())<128*1024*1024,"Presentation too large")
        count=slide_preview("input",out,s["index"])
        engine="slide-layout"
    elif s.get("source") and f=="pdf":
        engine,count=redesigned("input",out,s["accent"])
    elif s.get("source") and f=="pptx":
        from pptx import Presentation
        with zipfile.ZipFile("input") as z:
            check(sum(i.file_size for i in z.infolist())<128*1024*1024,"Presentation too large")
        deck=Presentation("input")
        edit=s["replace"]
        slide=deck.slides[edit["slide"]-1]
        hits=[r for shape in slide.shapes if shape.has_text_frame for p in shape.text_frame.paragraphs for r in p.runs if edit["find"] in r.text]
        check(len(hits)==1 and hits[0].text.count(edit["find"])==1,"Need a unique match in one text run")
        hits[0].text=hits[0].text.replace(edit["find"],edit["text"])
        deck.save(out)
        engine,count="python-pptx",len(Presentation(out).slides)
    elif f in ("pdf","docx","pptx","xlsx"):
        engine,count=office(f,s,out)
    elif f=="zip":
        seen=set()
        with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:
            for item in s["files"]:
                name=item["path"]
                check(not re.search(r'[\\:*?"<>|\x00-\x1f]',name) and all(c and not c.endswith((" ",".")) and not PureWindowsPath(c).is_reserved() for c in name.split("/")),"Unsafe ZIP entry")
                check(name.casefold() not in seen,"Duplicate ZIP entry")
                seen.add(name.casefold())
                z.writestr(name,item["content"])
        with zipfile.ZipFile(out) as z:
            check(seen and z.testzip() is None,"Invalid archive")
        engine="zipfile"
    elif f=="csv":
        with out.open("w",encoding="utf8",newline="") as handle:
            csv.writer(handle).writerows(grid(s["rows"]))
        count=len(list(csv.reader(io.StringIO(out.read_text(encoding="utf8")))))
    else:
        check(f in ["html","json","md","txt"],"Unsupported format")
        if f=="json":
            json.loads(s["content"],parse_constant=lambda x: check(False,"Invalid JSON"))
        out.write_bytes(s["content"].encode())
    check(out.stat().st_size,"Empty output")
    if "expected" in s:
        check(count==s["expected"],f'Expected {s["expected"]}, measured {count}')
    warnings=[]
    if f=="pdf":
        check(inspect_pdf(out)==count,"Rendered count mismatch")
    if s.get("source") and f=="docx":
        warnings.append("Text reconstruction only. Check extracted characters and layout against the original.")
    if f=="pptx":
        warnings.append("Slide overflow estimates require visual review.")
    if f=="xlsx":
        warnings.append("Formula results have not been recalculated.")
    return dict(engine=engine,count=count,warnings=warnings,sha256=hashlib.sha256(out.read_bytes()).hexdigest())

if __name__=="__main__":
    try:
        if getattr(sys,"frozen",False):
            os.environ["PLAYWRIGHT_BROWSERS_PATH"]=str(Path(sys.executable).parent/"browsers")
        spec=json.loads(sys.stdin.buffer.read())
        check(spec["format"] in ("preview","pdf","docx","pptx","xlsx","md","html","txt","json","csv","zip"),"Invalid format")
        print(json.dumps(render(spec,Path("result."+spec["format"]))))
    except Exception as exc:
        print(str(exc)[:500],file=sys.stderr)
        sys.exit(1)
