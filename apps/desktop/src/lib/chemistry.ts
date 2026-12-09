/**
 * Conservative auto-formatting of bare chemical formulas in prose ("H2SO4" -> H<sub>2</sub>SO<sub>4</sub>).
 * A token is only formatted when it parses completely against the element table AND carries evidence of being
 * a formula (a subscript >= 2, or an explicit `^` charge). Everything else is returned untouched.
 */
export type ChemSeg = { t: "text"; v: string } | { t: "sub"; v: string } | { t: "sup"; v: string };

const ELEMENTS = new Set(("H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr").split(" "));
/** Lone elements that are commonly written with a subscript (diatomic gases). */
const DIATOMIC = new Set(["H2", "N2", "O2", "F2", "Cl2", "Br2"]);
/** Tokens that parse as formulas but are far more likely product / version names. */
const STOP = new Set(["PS2", "PS3", "PS4", "PS5", "OS2", "OS9", "OS8", "PC2", "CD4", "I2C", "I2S", "P2P", "B2B", "B2C", "C2C", "U2F", "W3C", "H2H", "N2N", "V2V", "K2K", "Y2K", "O2O", "S2S", "C3PO", "R2D2"]);

const TOKEN = /(?<![\p{L}\p{N}_./\\#@:%$&=+\-])(\d{0,3})((?:[A-Z][a-z]?\d{0,3}|\((?:[A-Z][a-z]?\d{0,3}){1,6}\)\d{0,3}){1,10})(\((?:aq|s|l|g)\))?(?:\^\{?(\d{0,2}[+\-])\}?)?(?![\p{L}\p{N}_/@\\\[])(?!\.[\p{L}\p{N}])(?![+\-])/gu;
const PART = /([A-Z][a-z]?)(\d{0,3})|(\()|(\))(\d{0,3})/g;
const ARROW = /(?<=\s)(<=>|<->|->)(?=\s)/g;
const ARROW_CH: Record<string, string> = { "->": "→", "<=>": "⇌", "<->": "↔" };

interface Parsed { segs: ChemSeg[]; hasSub: boolean; elements: number; lone: string | null }

/** Parse a bare formula (no coefficient / charge); null if any symbol is not an element or digits are implausible. */
function parseFormula(f: string): Parsed | null {
  const segs: ChemSeg[] = [];
  let hasSub = false, elements = 0, pos = 0, last = "";
  PART.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = PART.exec(f)); ) {
    if (m.index !== pos) return null;
    pos = m.index + m[0].length;
    if (m[1]) {
      if (!ELEMENTS.has(m[1])) return null;
      elements++; last = m[1] + m[2]!;
      segs.push({ t: "text", v: m[1] });
      if (m[2]) { if (/^0|^1$/.test(m[2])) return null; segs.push({ t: "sub", v: m[2] }); hasSub = true; }
    } else if (m[3]) segs.push({ t: "text", v: "(" });
    else {
      segs.push({ t: "text", v: ")" });
      if (m[5]) { if (/^0|^1$/.test(m[5])) return null; segs.push({ t: "sub", v: m[5] }); hasSub = true; }
    }
  }
  if (pos !== f.length) return null;
  return { segs, hasSub, elements, lone: elements === 1 && !f.includes("(") ? last : null };
}

const merge = (segs: ChemSeg[]): ChemSeg[] => {
  const out: ChemSeg[] = [];
  for (const s of segs) {
    const p = out[out.length - 1];
    if (p && p.t === s.t) p.v += s.v; else out.push({ ...s });
  }
  return out;
};

/**
 * Split `text` into plain / subscript / superscript segments. Concatenating the `v` of all segments gives the
 * original text apart from arrows (`->` `<=>` `<->` between spaces, only when a formula was found) and
 * `^` charge markers. Returns a single text segment when nothing qualifies.
 */
export function formatChemistry(text: string): ChemSeg[] {
  if (text.length < 2 || text.length > 20000) return [{ t: "text", v: text }];
  const out: ChemSeg[] = [];
  let at = 0, found = false;
  TOKEN.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TOKEN.exec(text)); ) {
    const [whole, coef = "", formula = "", state = "", charge = ""] = m;
    if (STOP.has(formula)) continue;
    const p = parseFormula(formula);
    if (!p) continue;
    const ok = charge ? p.elements >= 1 : p.hasSub && (p.lone === null || DIATOMIC.has(p.lone));
    if (!ok) continue;
    if (p.lone !== null && !charge && !p.hasSub) continue;
    // A leading coefficient is only plausible before a formula that is not preceded by a word-ish digit run.
    if (m.index > at) out.push({ t: "text", v: text.slice(at, m.index) });
    if (coef) out.push({ t: "text", v: coef });
    out.push(...p.segs);
    if (state) out.push({ t: "text", v: state });
    if (charge) out.push({ t: "sup", v: charge.replace("-", "−") });
    at = m.index + whole.length;
    found = true;
  }
  if (!found) return [{ t: "text", v: text }];
  out.push({ t: "text", v: text.slice(at) });
  // Arrows only count in text that is demonstrably chemical.
  return merge(out.map((s) => (s.t === "text" ? { t: "text" as const, v: s.v.replace(ARROW, (a) => ARROW_CH[a]!) } : s)));
}

/** Debug / test rendering: `H_{2}SO_{4}`, `Fe^{3+}`. */
export function chemDebug(segs: ChemSeg[]): string {
  return segs.map((s) => (s.t === "text" ? s.v : s.t === "sub" ? `_{${s.v}}` : `^{${s.v}}`)).join("");
}
