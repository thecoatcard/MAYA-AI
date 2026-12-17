import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsSection, DataSection, FilesSection, PrivacySection } from "./OtherSections.js";

const h = vi.hoisted(() => ({
  i: 0, cells: new Map<number, unknown>(), nodes: [] as ReactElement<any>[], effects: [] as (() => unknown)[],
  pick: vi.fn(), open: vi.fn(), ws: { workspace:{cwd:"fixture-current",recent:[{name:"One",path:"fixture-one"},{name:"Two",path:"fixture-two"}]}, changingWorkspace:false, backend:"ready", sessions:[{id:"reviewed"}], refreshSessions:vi.fn() },
  setMode:vi.fn(), reset:vi.fn(), request:vi.fn(), current:"reviewed",
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (init: unknown) => {
    const i=h.i++;
    if (!h.cells.has(i)) h.cells.set(i,init);
    return [h.cells.get(i),(next: unknown)=>h.cells.set(i,next)];
  },
  useRef: (init: unknown) => {
    const i=h.i++;
    if (!h.cells.has(i)) h.cells.set(i,{current:init});
    return h.cells.get(i);
  },
  useLayoutEffect:(fn:()=>unknown)=>{h.effects.push(fn);},
}));
vi.mock("../../hooks/useTransport.js",()=>({useRequest:()=>({data:{webSearch:false}})}));
vi.mock("../../workbench/appContext.js",()=>({useApp:()=>({
  ws:h.ws, chat:{sessionId:h.current, reset:h.reset},
  mode:{mode:"manual", setMode:h.setMode},tp:{request:h.request,onEvent:()=>()=>{}},
})}));
vi.mock("../../workbench/useWorkbench.js",()=>({useWorkbench:()=>({pickWorkspace:h.pick})}));
vi.mock("../../workbench/ActivityBar.js",()=>({activityShortcut:()=>""}));
vi.mock("../../components/ConfirmDialog.js",()=>({ConfirmDialog:()=>null}));
vi.mock("./WorkspaceIndex.js",()=>({WorkspaceIndex:()=>null}));

function render(component: ()=>ReactElement) {
  h.i=0;h.nodes=[];h.effects=[];
  const root=component();
  function list(node: unknown): void {
    if (Array.isArray(node)) return node.forEach(list);
    if (!isValidElement<{children?:unknown}>(node)) return;
    h.nodes.push(node);
    list(node.props.children);
  }
  list(root);
  return renderToStaticMarkup(root);
}
const get=(fn:(x:ReactElement<any>)=>boolean)=>h.nodes.find(fn)?.props;
const button=(label:string)=>get(n=>n.type==="button" && (n.props.children===label || n.props["aria-label"]===label));
const noDefault={preventDefault(){}};
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
afterEach(()=>{h.cells.clear();h.current="reviewed";h.ws.changingWorkspace=false;vi.clearAllMocks();vi.unstubAllGlobals();});

it("keeps the manual path and blocks a second folder change until the first completes",async()=>{
  let complete!: (ok:boolean)=>void;
  h.pick.mockImplementation(()=>new Promise(r=>{complete=r;}));
  render(FilesSection);
  get(n=>n.props["aria-label"]==="Folder path").onChange({target:{value:"fixture-bad"}});
  render(FilesSection); get(n=>n.type==="form").onSubmit(noDefault);
  await settle();
  expect(h.pick).toHaveBeenCalledExactlyOnceWith("fixture-bad",{navigateOnSuccess:true});
  render(FilesSection);
  expect(button("Open folder One: fixture-one").disabled).toBe(true);
  button("Open folder One: fixture-one").onClick();
  expect(h.pick).toHaveBeenCalledOnce();
  complete(false); await settle();
  expect(render(FilesSection)).toContain("Could not switch folders");
  expect(get(n=>n.props["aria-label"]==="Folder path").value).toBe("fixture-bad");
  expect(button("Open folder Two: fixture-two")?.disabled).toBe(false);
});

it("announces distinct picker and Explorer failures without claiming metadata is missing",async()=>{
  vi.stubGlobal("window",{coatcard:{pickFolder:vi.fn().mockRejectedValue(new Error("fake denied")),openPath:h.open.mockRejectedValue(new Error("fake denied"))}});
  const fixtureAction=(className:string)=>get(n=>n.type==="button" && n.props.className===className && Array.isArray(n.props.children));
  render(FilesSection);
  fixtureAction("btn small").onClick(); await settle();
  expect(render(FilesSection)).toContain("Could not open the folder picker");
  const reveal=h.nodes.filter(n=>n.type==="button" && Array.isArray(n.props.children)).map(n=>n.props);
  reveal[1].onClick(); await settle();
  expect(render(FilesSection)).toContain("Could not show the working folder");
  reveal[2].onClick(); await settle();
  expect(render(FilesSection)).toContain("the app may not be able to access it");
});

it("progresses through the mode radio group by arrows with one tab stop",()=>{
  render(AgentsSection);
  const radios=h.nodes.filter(n=>n.props.role==="radio");
  expect(radios.filter(n=>n.props.tabIndex===0)).toHaveLength(1);
  const idx=radios.findIndex(n=>n.props.tabIndex===0);
  const next=radios[(idx+1)%radios.length]!;
  const focus=vi.fn();
  next.props.ref({focus});
  radios[idx]!.props.onKeyDown({key:"ArrowRight",...noDefault});
  expect(focus).toHaveBeenCalledOnce();
  expect(h.setMode).toHaveBeenCalledExactlyOnceWith(next.props["data-mode"]);
  render(AgentsSection);
  expect(h.nodes.filter(n=>n.props.role==="radio" && n.props.tabIndex===0)[0]?.props["data-mode"]).toBe(next.props["data-mode"]);
});

it.each([[false, "reviewed", false], [true,"other",false],[true,"reviewed",true]])("resets only a confirmed delete of the current conversation (%s, %s)",async(ok,active,shouldReset)=>{
  h.current=active as string;
  h.request.mockImplementation(async (method:string)=>method==="sessions.list"?[{id:"reviewed"}]:{ok});
  render(DataSection); h.effects.forEach(fn=>fn());
  render(DataSection);
  const review=get(n=>n.type==="button" && n.props.children==="Delete all conversations...");
  review.onClick(); await settle();
  render(DataSection);
  const dialog=get(n=>n.props.confirmLabel==="Delete all");
  dialog.onConfirm(); await settle();
  expect(h.reset).toHaveBeenCalledTimes(shouldReset?1:0);
});

it("discloses account, gateway, marketplace and enrolled voice separately",()=>{
  const markup=render(PrivacySection);
  for (const content of ["verification code to AiMagic Backend","does not use a direct Gemini API key","AiMagic Backend and Composio","external account-authorization","An unenrolled device cannot start","sends microphone audio while the mic is on","does not stream your microphone to another provider"]) expect(markup).toContain(content);
  expect(markup).not.toContain("There are no accounts");
});
