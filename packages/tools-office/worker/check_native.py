"""Windows release check. Only opens documents generated here from constant inputs."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess, sys, json
import win32com.client

def verify(root):
    pages=[{"title":f"Chapter {i}", "body":"A brief explanation of the example."} for i in range(1,16)]
    for fmt in ("docx","xlsx","pptx"):
        spec=dict(format=fmt,version=1,accent="164567",pages=pages,sheets=[
            dict(name="Input",rows=[["Value"],[18]]),dict(name="Report",rows=[["Total"],["=Input!A2+2"]])])
        subprocess.run([sys.executable,"-I",str(Path(__file__).resolve().parent/"render.py")],
                       cwd=root,input=json.dumps(spec).encode(),check=True,timeout=80)
    for app,extension in [("Word","docx"),("Excel","xlsx"),("PowerPoint","pptx")]:
        path=str(root/("result."+extension))
        instance=win32com.client.DispatchEx(app+".Application")
        doc=None
        try:
            if app=="PowerPoint":
                doc=instance.Presentations.Open(path,ReadOnly=True,WithWindow=False)
                assert doc.Slides.Count==15
                for slide in doc.Slides:
                    for shape in slide.Shapes:
                        if shape.HasTextFrame and shape.TextFrame.HasText:
                            assert shape.TextFrame.TextRange.BoundHeight <= shape.Height+2
                doc.Slides(1).Export(str(root/"slide.png"),"PNG")
                assert (root/"slide.png").stat().st_size>100
            elif app=="Word":
                doc=instance.Documents.Open(path,ReadOnly=True,AddToRecentFiles=False,Visible=False)
                assert doc.ComputeStatistics(2)==15
                assert "Chapter 15" in doc.Content.Text
            else:
                doc=instance.Workbooks.Open(path,UpdateLinks=0,ReadOnly=True,AddToMru=False)
                assert doc.Worksheets.Count==2
                assert doc.Worksheets("Report").Range("A2").Value==20
            print(app,"verified",flush=True)
        finally:
            if doc is not None:
                if app=="PowerPoint": doc.Close()
                else: doc.Close(False)
            if app!="PowerPoint" or instance.Presentations.Count==0:
                instance.Quit()

if __name__=="__main__":
    with TemporaryDirectory() as folder:
        verify(Path(folder))
