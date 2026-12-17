---
name: pdf
description: Create or inspect a fixed-layout PDF report, printable brief, handout, or merged packet with the local PDF tools.
when_to_use: Use for PDF deliverables, page-by-page inspection, or merging existing PDFs. Use docx for an editable Word source.
---

# PDF: compose, check, deliver

- Start with purpose, audience, and the decisions or tasks the reader needs. Put the main answer early. Use clear heading levels, concise paragraphs, readable margins and adequate contrast. Make long tables narrow enough to scan; repeat column labels and include units. Page breaks should separate distinct sections, not strand a heading.
- Use `create_pdf` for a new A4 document (no custom page size or non-Latin font support in this tool) or `merge_pdf` for an explicitly ordered set of PDFs. Keep originals untouched and use a distinct output name. Tool availability and caller permissions still apply. Do not execute copied scripts or send material to another service.
- Confirm the output tool succeeded on the exact path. Then `read_document` on that path; spot-check page markers and important content. When merging, check the expected input/page sequence from what can be extracted. Image-bearing pages without extractable text are not proof of blank content; no OCR was performed.
- `validate_document` is an OOXML validator, not a PDF validator. Text extraction does not verify appearance, overlap, clipping, color, accessibility, or font embedding. If verified visual rendering is not available, say so; do not claim you saw the pages. Treat unsupported glyph warnings as an output defect to resolve or disclose; use an editable DOCX alternative when the requested script cannot render.

Reference: Anthropic's public [Agent Skills workflow](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills) illustrates loading a tailored workflow as needed. This card describes CoatcardAI's own tools.
