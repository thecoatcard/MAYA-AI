import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from render import render

class Verification(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
    def run_spec(self,fmt,**payload):
        return render(dict(version=1,format=fmt,accent="19495D",**payload),self.root/("out."+fmt))
    def test_browser_failure(self):
        with patch("playwright.sync_api.sync_playwright",side_effect=RuntimeError("unavailable")):
            result=self.run_spec("pdf",pages=[dict(title="First",body="English")],expected=1)
            self.assertEqual(result["engine"],"reportlab")
            with self.assertRaisesRegex(ValueError,"Unicode"):
                self.run_spec("pdf",pages=[dict(title="Hindi",body="नमस्ते")])
    def test_overflow(self):
        with self.assertRaisesRegex(ValueError,"overflow"):
            self.run_spec("pptx",pages=[dict(title="Title",body="word "*700)])
    def test_formula(self):
        with self.assertRaisesRegex(ValueError,"formula"):
            self.run_spec("xlsx",sheets=[dict(name="One",rows=[["=#REF!"]])])
    def test_paths(self):
        for path in ("/file","../f","C:/file","a/../b","con.txt","a//b"):
            with self.subTest(path=path),self.assertRaisesRegex(ValueError,"Unsafe"):
                self.run_spec("zip",files=[dict(path=path,content="bad")])
    def test_json(self):
        with self.assertRaises(ValueError):
            self.run_spec("json",content='{"bad":NaN}')
    def test_structure(self):
        with self.assertRaisesRegex(ValueError,"Invalid spec"):
            render(dict(version=2),self.root/"out.txt")
    def test_native_slide_edit_preserves_other_slides(self):
        from pptx import Presentation
        import os
        slides=[dict(title=f"Part {i}",body="Original") for i in range(1,16)]
        self.run_spec("pptx",pages=slides)
        (self.root/"out.pptx").rename(self.root/"input")
        previous=os.getcwd()
        try:
            os.chdir(self.root)
            self.run_spec("pptx",source="deck.pptx",replace=dict(slide=4,find="Original",text="Revised"))
        finally:
            os.chdir(previous)
        original=Presentation(self.root/"input")
        changed=Presentation(self.root/"out.pptx")
        self.assertEqual(changed.slides[3].placeholders[1].text,"Revised")
        for n in range(15):
            if n!=3:
                self.assertEqual(original.slides[n]._element.xml,changed.slides[n]._element.xml)
