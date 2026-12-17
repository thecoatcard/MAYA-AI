import { isValidElement, type ReactElement } from "react";
import { expect, it, vi, beforeEach, afterEach } from "vitest";
import { ThemePicker } from "./ThemePicker.js";
import { BUILTIN_THEMES } from "../lib/theme/registry.js";
import { MAX_THEME_BYTES, THEME_SIZE_ERROR, parseThemeJson } from "../lib/theme/schema.js";

const h = vi.hoisted(() => ({ i:0, slots:new Map<number,any>(), ui:[] as ReactElement<any>[], pref:vi.fn(), preview:vi.fn(), save:vi.fn(), remove:vi.fn(), users:[] as any[] }));
vi.mock("react",async (original)=>({
  ...await original<typeof import("react")>(),
  useState:(init:any)=>{const i=h.i++;if(!h.slots.has(i))h.slots.set(i,init);return [h.slots.get(i),(next:any)=>h.slots.set(i,next)];},
  useRef:(init:any)=>{const i=h.i++;if(!h.slots.has(i))h.slots.set(i,{current:init});return h.slots.get(i);},
  useEffect:()=>{}, useLayoutEffect:()=>{},
}));
vi.mock("../hooks/useTheme.js",()=>({useTheme:()=>({
  pref:"system",pair:{dark:"coatcard-dark",light:"coatcard-light"}, get builtins(){return BUILTIN_THEMES;},userThemes:h.users,
  themeId:"coatcard-dark",savedId:"coatcard-dark",setPref:h.pref,preview:h.preview,importTheme:h.save,removeUserTheme:h.remove,
})}));
function render(){
  h.i=0;h.ui=[];
  function walk(n:unknown):void {if(Array.isArray(n)) return n.forEach(walk); if(isValidElement<any>(n)){h.ui.push(n);walk(n.props.children);}}
  walk(ThemePicker());
}
const get=(f:(n:ReactElement<any>)=>boolean)=>h.ui.find(f)?.props;
const action=(text:string)=>get(n=>n.type==="button"&&n.props.children===text);
const upload=(file:{size:number; text:()=>Promise<string>})=>get(n=>n.type==="input").onChange({target:{files:[file],value:"fake"}});
const settle=async()=>{for(let i=0;i<8;i++) await Promise.resolve();};
const fixture={id:"fixture",name:"Fixture theme",type:"dark",tokens:{"accent.base":"#123456"}};
const raw=JSON.stringify(fixture);
afterEach(()=>vi.unstubAllGlobals());
beforeEach(()=>{h.slots.clear();h.users=[];vi.clearAllMocks();});

it("uses one UTF-8 limit for the parser and file read and shows read failures without apply",async()=>{
  expect(parseThemeJson(raw.padEnd(MAX_THEME_BYTES," ")).ok).toBe(true);
  expect(parseThemeJson("é".repeat(MAX_THEME_BYTES/2+1))).toEqual({ok:false,errors:[THEME_SIZE_ERROR]});
  render();
  const tooBig=vi.fn();
  upload({size:MAX_THEME_BYTES+1,text:tooBig}); await settle();
  expect(tooBig).not.toHaveBeenCalled();
  render(); expect(get(n=>n.type==="li"&&n.props.children===THEME_SIZE_ERROR)).toBeTruthy();
  upload({size:MAX_THEME_BYTES,text:vi.fn().mockRejectedValue(new Error("fake read failure"))});await settle();
  render(); expect(get(n=>n.type==="li"&&String(n.props.children).includes("Could not read"))).toBeTruthy();
  expect(h.save).not.toHaveBeenCalled(); expect(h.pref).not.toHaveBeenCalled();
});

it("previews and cancels a replacement before committing or applying any imported theme",async()=>{
  h.users=[{...fixture,name:"Existing"}];
  render();
  upload({size:raw.length,text:async()=>raw}); await settle();render();
  expect(action("Replace and apply theme")).toBeTruthy();
  expect(h.save).not.toHaveBeenCalled();expect(h.pref).not.toHaveBeenCalled();
  action("Cancel theme import").onClick();render();
  expect(action("Replace and apply theme")).toBeUndefined();
  expect(h.save).not.toHaveBeenCalled();
  upload({size:raw.length,text:async()=>raw});await settle();render();
  h.save.mockReturnValue({ok:true,theme:fixture,replaced:true});
  action("Replace and apply theme").onClick();
  expect(h.save).toHaveBeenCalledExactlyOnceWith(raw);
  expect(h.pref).toHaveBeenCalledExactlyOnceWith("fixture");
});

it("has one gallery tab stop and moves it with focus without applying",()=>{
  render();
  const radios=h.ui.filter(n=>n.props.role==="radio");
  expect(radios.filter(n=>n.props.tabIndex===0)).toHaveLength(1);
  const old={focus:vi.fn()};
  const next={focus: vi.fn(()=>radios[1]!.props.onFocus())};
  vi.stubGlobal("document",{activeElement:old});
  const grid = get(n=>n.props.role==="radiogroup");
  grid.ref.current={querySelectorAll:()=>[old,next]};
  grid.onKeyDown({key:"ArrowRight",preventDefault:vi.fn()});
  expect(next.focus).toHaveBeenCalledOnce();
  render();
  expect(h.ui.filter(n=>n.props.role==="radio" && n.props.tabIndex===0).map(x=>x.key)).toEqual([radios[1]!.key]);
  expect(h.preview).toHaveBeenLastCalledWith(radios[1]!.key);
  expect(h.pref).not.toHaveBeenCalled();
});

it("does not delete before confirmation and supports cancel without touching preferences",()=>{
  h.users=[fixture];
  render();
  get(n=>n.props["aria-label"]==="Delete imported theme Fixture theme").onClick();
  render();
  expect(action("Confirm theme deletion")).toBeTruthy();
  expect(h.remove).not.toHaveBeenCalled();
  action("Cancel theme deletion").onClick();render();
  expect(action("Confirm theme deletion")).toBeUndefined();
  expect(h.remove).not.toHaveBeenCalled();
});
