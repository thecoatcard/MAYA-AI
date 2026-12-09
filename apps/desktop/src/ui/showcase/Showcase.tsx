import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CopyIcon, GearIcon, GridIcon, InboxIcon, ListIcon, PencilIcon, PlusIcon, RefreshIcon, TrashIcon } from "../../components/Icons.js";
import { applyDensity } from "../../lib/layout/density.js";
import { setMotionPref } from "../../lib/motion.js";
import { notify } from "../../lib/workbench/notify.js";
import { applyTheme } from "../../lib/theme/apply.js";
import { BUILTIN_THEMES, resolveTheme } from "../../lib/theme/registry.js";
import {
  Badge, Banner, Button, Card, Checkbox, Chip, Cluster, Dialog, Divider, EmptyState, FormField, IconButton, Input, Kbd, KbdCombo, ListRow, Menu, MenuItem, MenuLabel, MenuSeparator,
  PanelHeader, Popover, Radio, RadioGroup, SearchInput, SectionHeader, Segmented, Select, Skeleton, SortTh, Spinner, Stack, StatusDot, Switch, Table, Tabs, Tag, Textarea, ToastViewport, Tooltip, VisuallyHidden,
  type SortDir,
} from "../index.js";
import "./showcase.css";

const THEMES = BUILTIN_THEMES.map((t) => ({ id: t.id, name: t.name }));
type Density = "comfortable" | "compact";
type Motion = "full" | "reduced" | "off";

function Cell({ title, children, id, wide }: { title: string; children: ReactNode; id?: string; wide?: boolean }) {
  return <section id={id} className={wide ? "sc-cell sc-cell--wide" : "sc-cell"} aria-label={title}><h3 className="sc-cell__title">{title}</h3><div className="sc-cell__body">{children}</div></section>;
}
const Label = ({ children }: { children: ReactNode }) => <span className="sc-label">{children}</span>;

export function setShowcaseTheme(id: string) { const def = BUILTIN_THEMES.find((t) => t.id === id); if (def) applyTheme(resolveTheme(def), { persist: false }); }

export function Showcase() {
  const q = useMemo(() => new URLSearchParams(location.search), []);
  const [theme, setTheme] = useState(q.get("theme") ?? "coatcard-dark");
  const [density, setDensity] = useState<Density>(q.get("density") === "compact" ? "compact" : "comfortable");
  const [motion, setMotion] = useState<Motion>("full");
  useEffect(() => { setShowcaseTheme(theme); }, [theme]);
  useEffect(() => { applyDensity(density); }, [density]);
  useEffect(() => { setMotionPref(motion, false); }, [motion]);
  useEffect(() => {
    (window as unknown as { __ui: unknown }).__ui = { setTheme, setDensity, setMotion, themes: THEMES.map((t) => t.id) };
    document.title = "Coatcard UI showcase";
  }, []);

  return (
    <div className="sc">
      <header className="sc-bar" role="banner">
        <h1 className="sc-bar__title">UI primitives</h1>
        <Cluster gap="3">
          <FormField label="Theme" layout="stacked" className="sc-bar__field" id="sc-theme">
            <Select aria-label="Theme" size="sm" value={theme} onChange={(e) => setTheme(e.target.value)}>{THEMES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>
          </FormField>
          <Stack gap="1h"><Label>Density</Label><Segmented label="Density" size="sm" value={density} onChange={setDensity} items={[{ id: "comfortable", label: "Comfortable" }, { id: "compact", label: "Compact" }]} /></Stack>
          <Stack gap="1h"><Label>Motion</Label><Segmented label="Motion" size="sm" value={motion} onChange={setMotion} items={[{ id: "full", label: "Full" }, { id: "reduced", label: "Reduced" }, { id: "off", label: "Off" }]} /></Stack>
        </Cluster>
      </header>
      <main className="sc-grid">
        <ButtonCells />
        <FormCells />
        <ChoiceCells />
        <NavCells />
        <DisplayCells />
        <OverlayCells />
        <SurfaceCells />
        <KeyMap />
      </main>
      <ToastViewport />
    </div>
  );
}

/* ------------------------------------------------------------------ cells */

function ButtonCells() {
  const [saved, setSaved] = useState(false);
  const [on, setOn] = useState(false);
  return (
    <>
      <Cell title="Button variants" id="sc-buttons">
        <Cluster gap="2"><Button variant="primary">Primary</Button><Button>Secondary</Button><Button variant="ghost">Ghost</Button><Button variant="danger">Danger</Button><Button variant="danger-ghost">Danger ghost</Button><Button variant="link">Link</Button></Cluster>
        <Label>Small</Label>
        <Cluster gap="2"><Button size="sm" variant="primary">Primary</Button><Button size="sm">Secondary</Button><Button size="sm" variant="ghost">Ghost</Button><Button size="sm" variant="danger">Danger</Button></Cluster>
        <Label>Icons leading and trailing, full width</Label>
        <Cluster gap="2"><Button iconLeading={<PlusIcon size={14} />}>Add</Button><Button iconTrailing={<RefreshIcon size={14} />}>Refresh</Button></Cluster>
        <Button full iconLeading={<PlusIcon size={14} />} variant="primary">Full width</Button>
      </Cell>
      <Cell title="Button states" id="sc-button-states">
        <Label>Disabled (aria-disabled, still focusable)</Label>
        <Cluster gap="2"><Button variant="primary" disabled>Primary</Button><Button disabled>Secondary</Button><Button variant="ghost" disabled>Ghost</Button><Button variant="danger" disabled>Danger</Button></Cluster>
        <Label>Loading (spinner after 200 ms, label and width kept)</Label>
        <Cluster gap="2"><Button variant="primary" loading id="sc-loading">Saving</Button><Button loading>Loading</Button><Button variant="danger" loading>Deleting</Button></Cluster>
        <Label>Success (1.2 s, announced)</Label>
        <Cluster gap="2"><Button id="sc-success" success={saved} successLabel="Copied" iconLeading={<CopyIcon size={14} />} onClick={() => { setSaved(true); setTimeout(() => setSaved(false), 1200); }}>Copy</Button></Cluster>
      </Cell>
      <Cell title="IconButton (aria-label + Tooltip)" id="sc-iconbuttons">
        <Cluster gap="2">
          <IconButton id="sc-tip" aria-label="Settings" shortcut={["Ctrl", ","]} icon={<GearIcon size={16} />} />
          <IconButton aria-label="Edit" icon={<PencilIcon size={16} />} />
          <IconButton aria-label="Toggle grid" pressed={on} onClick={() => setOn(!on)} icon={<GridIcon size={16} />} />
          <IconButton aria-label="Delete" variant="danger-ghost" icon={<TrashIcon size={16} />} />
          <IconButton aria-label="Refreshing" loading icon={<RefreshIcon size={16} />} />
          <IconButton aria-label="Unavailable" disabled icon={<PlusIcon size={16} />} />
          <IconButton aria-label="With badge" badge="" icon={<ListIcon size={16} />} />
          <IconButton aria-label="With count" badge="3" icon={<InboxIcon size={16} />} />
        </Cluster>
        <Label>Small</Label>
        <Cluster gap="2"><IconButton size="sm" aria-label="Edit small" icon={<PencilIcon size={14} />} /><IconButton size="sm" pressed aria-label="Pressed small" icon={<GridIcon size={14} />} /></Cluster>
      </Cell>
    </>
  );
}

function FormCells() {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  return (
    <>
      <Cell title="Input states" id="sc-inputs">
        <Input aria-label="Default" placeholder="Default" />
        <Input aria-label="Filled" defaultValue="Filled value" />
        <Input aria-label="Disabled" disabled defaultValue="Disabled" />
        <Input aria-label="Read only" readOnly defaultValue="Read only" />
        <Input aria-label="Invalid" invalid defaultValue="Invalid value" />
        <Input aria-label="Loading" loading defaultValue="Checking" />
        <Input aria-label="Success" success defaultValue="Looks good" />
        <Input aria-label="Small" size="sm" placeholder="Small" />
      </Cell>
      <Cell title="Search, Textarea, Select" id="sc-text">
        <SearchInput id="sc-search" aria-label="Search things" value={q} onChange={setQ} placeholder="Search things" />
        <Textarea id="sc-autogrow" aria-label="Auto-grow" autoGrow minRows={2} maxRows={5} placeholder="Auto-grows to 5 rows" value={text} onChange={(e) => setText(e.target.value)} />
        <Textarea aria-label="Fixed" placeholder="Fixed textarea" />
        <Textarea aria-label="Invalid" invalid defaultValue="Invalid" />
        <Select id="sc-select" aria-label="Model"><option>Alpha</option><option>Beta</option><option>Gamma</option></Select>
        <Select aria-label="Loading select" loading><option>Loading</option></Select>
        <Select aria-label="Invalid select" invalid><option>Invalid</option></Select>
        <Select aria-label="Disabled select" disabled><option>Disabled</option></Select>
        <Select aria-label="Panel select" size="sm" className="pn-select"><option>pn-select compat</option></Select>
      </Cell>
      <Cell title="FormField" id="sc-fields" wide>
        <div className="sc-two">
          <FormField label="Name" hint="Shown in the sidebar." required><Input placeholder="Project name" /></FormField>
          <FormField label="Endpoint" error="Enter a valid URL."><Input defaultValue="htp:/x" /></FormField>
          <FormField label="Token" success="Connection works."><Input defaultValue="ok" success /></FormField>
          <FormField label="Notes" hint="Optional."><Textarea /></FormField>
        </div>
        <FormField layout="row" label="Send crash reports" hint="Stacks below 640 px of container width."><Switch aria-label="Send crash reports" defaultChecked /></FormField>
      </Cell>
    </>
  );
}

function ChoiceCells() {
  const [loading, setLoading] = useState(false);
  return (
    <>
      <Cell title="Checkbox and Radio" id="sc-checks">
        <Checkbox label="Unchecked" />
        <Checkbox label="Checked" defaultChecked />
        <Checkbox label="Indeterminate" indeterminate />
        <Checkbox label="With description" description="Secondary text sits below." />
        <Checkbox label="Invalid" invalid />
        <Checkbox label="Disabled" disabled defaultChecked />
        <RadioGroup label="Provider" defaultValue="b">
          <Radio value="a" label="Option A" /><Radio value="b" label="Option B" description="Selected by default" /><Radio value="c" label="Option C (disabled)" disabled />
        </RadioGroup>
      </Cell>
      <Cell title="Switch" id="sc-switches">
        <Switch id="sc-switch" label="Off" />
        <Switch label="On" defaultChecked />
        <Switch label="With description" description="Applies immediately." defaultChecked />
        <Switch label="Disabled" disabled />
        <Switch label="Disabled on" disabled defaultChecked />
        <Switch label="Loading (click)" loading={loading} onCheckedChange={() => { setLoading(true); setTimeout(() => setLoading(false), 1200); }} />
        <Switch label="Invalid" invalid />
      </Cell>
      <Cell title="Segmented" id="sc-seg">
        <Segmented id="sc-seg-main" label="View" defaultValue="list" items={[{ id: "list", label: "List", icon: <ListIcon size={14} /> }, { id: "grid", label: "Grid", icon: <GridIcon size={14} /> }, { id: "table", label: "Table" }]} />
        <Segmented label="With disabled" defaultValue="a" items={[{ id: "a", label: "One" }, { id: "b", label: "Two", disabled: true }, { id: "c", label: "Three" }]} />
        <Segmented label="Loading" loading defaultValue="a" items={[{ id: "a", label: "One" }, { id: "b", label: "Two" }]} />
        <Segmented label="Pressed mode" mode="pressed" size="sm" defaultValue="a" items={[{ id: "a", label: "All" }, { id: "b", label: "Open" }, { id: "c", label: "Done" }]} />
        <Segmented label="Icon only" size="sm" defaultValue="list" items={[{ id: "list", label: null, ariaLabel: "List view", icon: <ListIcon size={14} /> }, { id: "grid", label: null, ariaLabel: "Grid view", icon: <GridIcon size={14} /> }]} />
      </Cell>
    </>
  );
}

function NavCells() {
  const items = (n: string) => [
    { id: "one", label: "Overview", panel: <p className="muted">Overview panel ({n})</p> },
    { id: "two", label: "Activity", badge: <Badge count={4} />, panel: <p className="muted">Activity panel ({n})</p> },
    { id: "three", label: "Errors", error: true, panel: <p className="muted">Errors panel ({n})</p> },
    { id: "four", label: "Disabled", disabled: true, panel: <p>Hidden</p> },
  ];
  return (
    <Cell title="Tabs (automatic, manual, dense)" id="sc-tabs" wide>
      <Tabs id="sc-tabs-auto" label="Automatic tabs" items={items("automatic")} />
      <Tabs label="Manual tabs" activation="manual" items={items("manual")} />
      <Tabs label="Dense tabs" dense items={[{ id: "a", label: "Terminal", panel: <p className="muted">Terminal</p> }, { id: "b", label: "Jobs", badge: <Spinner size={12} label="Running" hideLabel />, panel: <p className="muted">Jobs</p> }]} />
    </Cell>
  );
}

function DisplayCells() {
  const [sort, setSort] = useState<{ key: string; dir: SortDir }>({ key: "name", dir: "asc" });
  const rows = [["alpha.md", "Markdown", "1.2 KB"], ["budget.xlsx", "Spreadsheet", "48 KB"], ["deck.pptx", "Slides", "2.4 MB"], ["notes.txt", "Text", "300 B"]];
  const sorted = useMemo(() => { const i = sort.key === "name" ? 0 : sort.key === "kind" ? 1 : 2; const r = [...rows].sort((a, b) => a[i]!.localeCompare(b[i]!)); return sort.dir === "desc" ? r.reverse() : r; }, [sort]);
  const th = (key: string, label: string, numeric?: boolean) => <SortTh label={label} numeric={numeric} active={sort.key === key} dir={sort.key === key ? sort.dir : "none"} onSort={(dir) => setSort({ key, dir })} />;
  return (
    <>
      <Cell title="Badge, Tag, Chip, StatusDot" id="sc-badges">
        <Cluster gap="2"><Badge count={3} /><Badge count={12} tone="accent" /><Badge count={150} tone="attention" /><Badge count={0} /></Cluster>
        <Cluster gap="2"><Tag>Neutral</Tag><Tag tone="accent">Accent</Tag><Tag tone="ok">Done</Tag><Tag tone="warn">Needs input</Tag><Tag tone="bad">Failed</Tag><Tag tone="info">Info</Tag></Cluster>
        <Cluster gap="2"><Chip onRemove={() => {}} tone="accent">@src/app.ts</Chip><Chip onRemove={() => {}}>image.png</Chip></Cluster>
        <Stack gap="1"><StatusDot tone="ok" label="Connected" /><StatusDot tone="warn" label="Degraded" /><StatusDot tone="bad" label="Offline" /><StatusDot tone="info" label="Syncing" /><StatusDot label="Idle" /></Stack>
        <Cluster gap="2"><Kbd>Esc</Kbd><KbdCombo keys={["Ctrl", "B"]} /><KbdCombo keys={["Shift", "Alt", "F"]} /></Cluster>
      </Cell>
      <Cell title="Banner" id="sc-banners">
        <Banner tone="info" title="Heads up">Info uses role=status.</Banner>
        <Banner tone="success">Saved your changes.</Banner>
        <Banner tone="warn" actions={<Button size="sm">Review</Button>}>Warning uses role=alert.</Banner>
        <Banner tone="error" title="Could not connect" onDismiss={() => {}}>Error uses role=alert and can be dismissed.</Banner>
      </Cell>
      <Cell title="Spinner and Skeleton" id="sc-loading-cell">
        <Cluster gap="4"><Spinner size={12} /><Spinner size={14} /><Spinner size={16} /><Spinner size={20} label="Loading" /></Cluster>
        <Skeleton label="Loading lines" />
        <Skeleton block label="Loading block" />
      </Cell>
      <Cell title="Table (sticky header, sortable)" id="sc-table" wide>
        <Table sticky caption="Files" maxHeight="160px">
          <thead><tr>{th("name", "Name")}{th("kind", "Kind")}{th("size", "Size", true)}</tr></thead>
          <tbody>{sorted.map((r) => <tr key={r[0]}><td>{r[0]}</td><td>{r[1]}</td><td className="ui-num">{r[2]}</td></tr>)}</tbody>
        </Table>
        <Table caption="Empty table"><thead><tr><th>Name</th><th>Kind</th></tr></thead><tbody><tr><td colSpan={2}><EmptyState title="No files yet" text="Files the agent creates show up here." /></td></tr></tbody></Table>
      </Cell>
    </>
  );
}

function OverlayCells() {
  const [open, setOpen] = useState<null | "sm" | "destructive" | "md" | "error">(null);
  const [busy, setBusy] = useState(false);
  const [radio, setRadio] = useState("b");
  const [check, setCheck] = useState(true);
  const close = () => { setOpen(null); setBusy(false); };
  return (
    <>
      <Cell title="Menu and Popover" id="sc-menus">
        <Cluster gap="2">
          <Menu label="File actions" trigger={<Button id="sc-menu-trigger" iconTrailing={<span aria-hidden="true">v</span>}>Menu</Button>}>
            <MenuLabel>Actions</MenuLabel>
            <MenuItem icon={<PlusIcon size={14} />} shortcut={["Ctrl", "N"]}>New file</MenuItem>
            <MenuItem icon={<PencilIcon size={14} />} shortcut={["F2"]}>Rename</MenuItem>
            <MenuItem icon={<CopyIcon size={14} />} disabled>Copy (disabled)</MenuItem>
            <MenuSeparator />
            <MenuItem role="menuitemcheckbox" checked={check} keepOpen onSelect={() => setCheck(!check)}>Show hidden</MenuItem>
            <MenuItem role="menuitemradio" checked={radio === "a"} onSelect={() => setRadio("a")}>Sort by name</MenuItem>
            <MenuItem role="menuitemradio" checked={radio === "b"} onSelect={() => setRadio("b")}>Sort by date</MenuItem>
            <MenuSeparator />
            <MenuItem danger icon={<TrashIcon size={14} />}>Delete</MenuItem>
          </Menu>
          <Popover label="Mode picker" trigger={<Button id="sc-popover-trigger">Popover</Button>}>
            {({ close: c }) => (<Stack gap="2"><strong>Mode</strong><RadioGroup label="Mode" defaultValue="ask"><Radio value="ask" label="Ask" /><Radio value="auto" label="Auto" /></RadioGroup><Button size="sm" onClick={c}>Done</Button></Stack>)}
          </Popover>
          <Menu label="Edge menu" side="bottom" align="end" trigger={<Button id="sc-menu-edge" variant="ghost">Flips and clamps</Button>}>
            <MenuItem>One</MenuItem><MenuItem>Two</MenuItem><MenuItem>Three</MenuItem>
          </Menu>
        </Cluster>
        <Label>Tooltips: hover or focus an IconButton above. Selected radio: {radio}.</Label>
      </Cell>
      <Cell title="Dialog and Toast" id="sc-dialogs">
        <Cluster gap="2">
          <Button id="sc-dialog-open" onClick={() => setOpen("sm")}>Confirm dialog</Button>
          <Button id="sc-dialog-destructive" variant="danger" onClick={() => setOpen("destructive")}>Destructive</Button>
          <Button onClick={() => setOpen("md")}>Form dialog</Button>
          <Button onClick={() => setOpen("error")}>With error</Button>
        </Cluster>
        <Cluster gap="2">
          <Button size="sm" onClick={() => notify.push({ text: "Everything is up to date.", tone: "info" })}>Info toast</Button>
          <Button size="sm" onClick={() => notify.push({ text: "Saved.", tone: "ok" })}>Success toast</Button>
          <Button size="sm" onClick={() => notify.push({ text: "Disk almost full.", tone: "warn", action: { label: "Review", run: () => {} } })}>Warn + action</Button>
          <Button size="sm" onClick={() => notify.push({ text: "Could not reach the server.", tone: "error" })}>Error toast</Button>
        </Cluster>
        <Dialog open={open === "sm"} onClose={close} size="sm" title="Archive project?" description="You can restore it later from Settings." confirmLabel="Archive" onConfirm={close}><p>This hides it from the sidebar.</p></Dialog>
        <Dialog open={open === "destructive"} onClose={close} size="sm" destructive busy={busy} title="Delete conversation?" description="This cannot be undone." confirmLabel="Delete" onConfirm={() => { setBusy(true); setTimeout(close, 1200); }} />
        <Dialog open={open === "md"} onClose={close} title="New task" confirmLabel="Start" onConfirm={close}>
          <Stack gap="3"><FormField label="Prompt" required><Textarea autoGrow /></FormField><FormField label="Mode"><Select><option>Ask</option><option>Auto</option></Select></FormField></Stack>
        </Dialog>
        <Dialog open={open === "error"} onClose={close} size="sm" title="Rename" error="That name is already used." confirmLabel="Rename" onConfirm={() => {}}><FormField label="Name"><Input defaultValue="Taken" /></FormField></Dialog>
      </Cell>
    </>
  );
}

function SurfaceCells() {
  const [sel, setSel] = useState(1);
  return (
    <>
      <Cell title="ListRow" id="sc-rows">
        <div role="list" className="ui-stack">
          {["Plan the release", "Write the changelog", "Review the diff"].map((t, i) => (
            <ListRow key={t} role="listitem" title={t} icon={<ListIcon size={14} />} meta={`${i + 2}m`} selected={sel === i} onClick={() => setSel(i)}
              actions={<><IconButton size="sm" aria-label={`Edit ${t}`} icon={<PencilIcon size={14} />} /><IconButton size="sm" variant="danger-ghost" aria-label={`Delete ${t}`} icon={<TrashIcon size={14} />} /></>} />
          ))}
          <ListRow role="listitem" title="Two-line row" description="Secondary description text" icon={<ListIcon size={14} />} meta="12 KB" onClick={() => {}} />
          <ListRow role="listitem" title="Disabled row" disabled icon={<ListIcon size={14} />} onClick={() => {}} />
          <ListRow role="listitem" title="" loading />
        </div>
      </Cell>
      <Cell title="Card, headers, layout" id="sc-cards">
        <Card><SectionHeader title="Section header" count={3} description="Description in dim text." actions={<Button size="sm">Action</Button>} /></Card>
        <Card interactive as="button" type="button">Interactive card (a button)</Card>
        <Card interactive as="button" type="button" selected>Selected card</Card>
        <Card><PanelHeader title="Panel header" actions={<IconButton size="sm" aria-label="Refresh panel" icon={<RefreshIcon size={14} />} />} /><Divider /><Stack gap="2"><span>Stack child one</span><span>Stack child two</span></Stack></Card>
        <Cluster gap="2"><Tag>Cluster</Tag><Tag>wraps</Tag><Tag>with a gap</Tag></Cluster>
        <VisuallyHidden>Visually hidden text for screen readers</VisuallyHidden>
      </Cell>
      <Cell title="EmptyState" id="sc-empty">
        <EmptyState icon={<InboxIcon size={20} />} title="No tasks yet" text="Tasks are longer jobs the agent runs in the background." action={<Button variant="primary" size="sm">New task</Button>} />
        <Divider />
        <EmptyState centered title="No results for “budget”" text="Try a different word or clear the filter." action={<Button size="sm">Clear filter</Button>} />
      </Cell>
    </>
  );
}

const KEYS: Array<[string, string]> = [
  ["Button, IconButton", "Tab focuses (ring). Enter or Space activates. aria-disabled and loading buttons stay focusable and ignore activation."],
  ["Tooltip", "Focus (keyboard) opens after 150 ms, hover after the delay token. Esc, blur, scroll or press closes."],
  ["Input, Textarea, Select", "Tab. Select is native: arrows, type-ahead, Enter, Esc as the OS list."],
  ["SearchInput", "Esc clears the field (and stops there). The clear button is in the tab order."],
  ["Checkbox, Radio", "Space toggles a checkbox. Radio group: arrow keys move and select, Tab enters on the checked radio."],
  ["Switch", "Space or Enter toggles (role=switch, aria-checked)."],
  ["Segmented", "Tab enters on the selected segment. Arrows, Home, End move and select (radiogroup). Pressed mode: arrows move, Space or Enter select."],
  ["Tabs", "Tab enters on the selected tab. Arrows, Home, End. Automatic selects on arrow; manual needs Enter or Space. Tab again moves to the panel."],
  ["Menu", "Enter, Space or ArrowDown opens on the first item (ArrowUp: last). Arrows, Home, End, type-ahead. Enter or Space select. Esc or Tab close and return focus."],
  ["Popover", "Opens with focus inside. Esc closes and returns focus. Outside press closes."],
  ["Dialog", "Tab and Shift+Tab are trapped. Esc closes (not while busy). Focus returns to the opener. Destructive: focus starts on Cancel."],
  ["Toast", "Pauses on hover and focus. Errors stay until dismissed."],
  ["Table", "Sortable header buttons: Enter or Space cycles ascending, descending, none (aria-sort). A sticky table is a focusable scroll region."],
  ["ListRow", "Row button is one Tab stop. Hover and focus-within reveal the row actions, which are always in the tab order."],
];
function KeyMap() {
  return (
    <Cell title="Keyboard map" id="sc-keys" wide>
      <Table caption="Keyboard map"><thead><tr><th>Primitive</th><th>Keys</th></tr></thead><tbody>{KEYS.map(([p, k]) => <tr key={p}><td className="sc-nowrap">{p}</td><td>{k}</td></tr>)}</tbody></Table>
    </Cell>
  );
}
