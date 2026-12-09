/** Viewport coordinates of a character offset inside a textarea, measured with an off-screen mirror element. */
const COPY = [
  "boxSizing", "width", "height", "overflowX", "overflowY", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize",
  "fontSizeAdjust", "lineHeight", "fontFamily", "textAlign", "textTransform", "textIndent", "textDecoration", "letterSpacing", "wordSpacing", "tabSize",
] as const;

export interface CaretRect { left: number; top: number; bottom: number; height: number }

export function caretRect(ta: HTMLTextAreaElement, index: number): CaretRect {
  const box = ta.getBoundingClientRect();
  const cs = getComputedStyle(ta);
  const mirror = document.createElement("div");
  const st = mirror.style;
  for (const p of COPY) (st as any)[p] = (cs as any)[p];
  st.position = "fixed"; st.visibility = "hidden"; st.top = "0"; st.left = "-9999px";
  st.whiteSpace = "pre-wrap"; st.overflowWrap = "break-word"; st.overflow = "hidden";
  mirror.textContent = ta.value.slice(0, index);
  const mark = document.createElement("span");
  mark.textContent = ta.value.slice(index) || ".";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4 || 18;
  const left = mark.offsetLeft - ta.scrollLeft;
  const top = mark.offsetTop - ta.scrollTop;
  document.body.removeChild(mirror);
  const l = box.left + left;
  const t = box.top + top;
  // Clamp into the textarea box: a scrolled-out caret must not send the popup off screen.
  const ct = Math.min(Math.max(t, box.top), box.bottom - lh);
  return { left: Math.min(Math.max(l, box.left), box.right), top: ct, bottom: ct + lh, height: lh };
}
