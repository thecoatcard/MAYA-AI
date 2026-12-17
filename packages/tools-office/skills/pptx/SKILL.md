---
name: pptx
description: Create a readable editable PowerPoint deck; inspect slide order, structure, and text with existing local tools.
when_to_use: Use when asked for slides, a presentation, a pitch deck, or a .pptx file.
---

# PowerPoint: plan a story, then build it

- Identify audience, decision, and presentation time. Start with the takeaway and organize the story into a few sections; end with the action or decision requested. Give each content slide one message and a useful title. Move background details to notes or an appendix.
- Use `create_pptx` for new decks. Use title/section slides for orientation, readable type and margins, consistent contrast, and intentional visuals. Limit dense lists. Give charts clear categories, units, time span and source; use finite aligned values, never invent missing measurements or fill gaps with zero. Prefer separate slides over squeezed or overlapping visuals.
- For an existing deck, inspect with `read_document`. Do not claim in-place slide edits: the current typed tool creates new decks. Keep the original or report that preserving its design/animations is not supported.
- Confirm the generated path, run `validate_document` on it, and reopen with `read_document` to spot-check slide order and content. An OOXML/setup check is not a visual inspection. Don't claim you saw layout, images or rendering unless a tool actually rendered and you reviewed it. Be explicit if only structure and extractable text were checked.

Reference: Anthropic's public [Agent Skills workflow](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills). This is an original CoatcardAI card, not the Claude runtime.
