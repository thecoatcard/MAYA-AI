---
name: pdf
description: Create or inspect a fixed-layout PDF report, printable brief, handout, or merged packet with the local PDF tools.
when_to_use: Use for PDF deliverables, including books and study guides, page-by-page inspection, or merging existing PDFs. Use docx for an editable Word source.
---

# PDF: compose, check, deliver

- Start with purpose, audience, and the decisions or tasks the reader needs. Put the main answer early. Use clear heading levels, concise paragraphs, readable margins and adequate contrast. Make long tables narrow enough to scan; repeat column labels and include units. Page breaks should separate distinct sections, not strand a heading.
- Use `create_pdf` for a new A4 document (no custom page size or non-Latin font support in this tool) or `merge_pdf` for an explicitly ordered set of PDFs. Keep originals untouched and use a distinct output name. Tool availability and caller permissions still apply. Do not execute copied scripts or send material to another service.
- Confirm the output tool succeeded on the exact path. Then `read_document` on that path; spot-check page markers and important content. When merging, check the expected input/page sequence from what can be extracted. Image-bearing pages without extractable text are not proof of blank content; no OCR was performed.
- `validate_document` is an OOXML validator, not a PDF validator. Text extraction does not verify appearance, overlap, clipping, color, accessibility, or font embedding. If verified visual rendering is not available, say so; do not claim you saw the pages. Treat unsupported glyph warnings as an output defect to resolve or disclose; use an editable DOCX alternative when the requested script cannot render.

## When the user asks for a book or long-form technical guide

- Write the manuscript, not just an outline. For a technical teaching manuscript, set `studyBook: true` on `create_pdf` for an outline-only guard; it is not a quality score and does not apply to an ordinary brief. Pick a useful reader level and scope if omitted, and state the assumptions. Use a chapter map as navigation, then develop the material in a logical sequence. Match depth to the request: a brief, cheat sheet, or one-page summary can be the right deliverable when requested.
- Build each teaching chapter around a learning goal, an explanation of why and how, and a worked example or application. For Java, name the intended version and prerequisites; progress from setup and basic programs to the requested concepts. Give complete runnable examples where useful, with consistent file/class names, imports, commands, and expected output. Label illustrative or intentionally broken snippets. Distinguish expected output from results actually executed; check technical claims against authoritative references when reference access is available and never invent references.
- Include common mistakes with corrections, practice exercises with hints or answer guidance, and a useful synthesis or next step, in proportion to scope. Avoid repeated filler, decorative blank pages, and fixed page targets. Use headings, paragraph blocks and code blocks, with intentional chapter breaks. If a single complete tool call or readable extraction cannot cover the book, produce coherent numbered volumes, each with a distinct path, and say exactly what was delivered.
- Confirm the exact output path, reopen with `read_document`, and inspect page count and representative content from the beginning, middle, and end. Verify the actual chapters contain explanations, worked examples, and practice where promised. A file size, page count, heading, or success receipt is not proof of completeness. If coverage is thin or text extraction is truncated, continue the work, verify readable parts, or label the output honestly as an outline, partial draft, or unverified. Reopening verifies extractable text, not rendered appearance, OCR, or code execution.

Reference: Anthropic's public [Agent Skills workflow](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills) illustrates loading a tailored workflow as needed. This card describes CoatcardAI's own tools.
