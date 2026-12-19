import {it,expect,afterAll} from "vitest";
import {mkdtempSync,readFileSync,existsSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {officeTools} from "./index.js";
const cwd=mkdtempSync(join(tmpdir(),"coat-worker-test-"));
afterAll(()=>rmSync(cwd,{recursive:true,force:true}));
const tool=officeTools.find(t=>t.name==="render_file")!;
const run=(path:string,args:object)=>tool.run(tool.schema.parse({path,...args}),{cwd});
const pages=(n:number)=>Array.from({length:n},(_,i)=>({title:"Part "+(i+1),body:"नमस्ते Hello"}));
const rows=[["Title","Value"],["Sample","2"]];
for(const [path,args] of [
  ...[1,10,50].map(n=>[n+".pdf",{pages:pages(n),expected:n}] as const),
  ["memo.docx",{pages:pages(2)}],["deck.pptx",{pages:pages(15),expected:15}],
  ["data.xlsx",{sheets:[{name:"One",rows},{name:"Two",rows}],expected:4}],
  ["data.csv",{rows,expected:2}],["project.zip",{files:[{path:"src/index.js",content:"export default 1"}]}],
  ...["json","md","html","txt"].map(ext=>["file."+ext,{content:'{"test":true}'}] as const)
] as const) it("renders "+path,async()=>{
  const result=JSON.parse(await run(path,args));
  expect(readFileSync(join(cwd,path)).length).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(join(cwd,".coatcard/renders",result.id+".json"),"utf8")).result.sha256).toEqual(result.sha256);
},60000);
it("protects prior files and rejects invalid inputs",async()=>{
  await run("a.txt",{content:"first"});
  await expect(run("a.txt",{content:"second"})).rejects.toThrow();
  expect(readFileSync(join(cwd,"a.txt"),"utf8")).toBe("first");
  await expect(run("../escape.txt",{content:"x"})).rejects.toThrow();
  await expect(run("bad.zip",{files:[{path:"../x",content:""}]})).rejects.toThrow(/Unsafe/);
  await expect(run("bad.csv",{rows:[["a"],["b","c"]]})).rejects.toThrow(/table/);
  await expect(run("bad.pptx",{pages:pages(1),expected:2})).rejects.toThrow(/measured/);
  expect(existsSync(join(cwd,"bad.pptx"))).toBe(false);
},30000);
it("revises a stored deck without replacing its parent and checks subsequent integrity",async()=>{
  const original=JSON.parse(await run("before.pptx",{pages:pages(3)}));
  const prior=readFileSync(join(cwd,"before.pptx"));
  const change={parentId:original.id,replace:{slide:2,find:"Part 2",text:"Updated"},expected:3};
  await run("after.pptx",change);
  expect(readFileSync(join(cwd,"before.pptx")).equals(prior)).toBe(true);
  rmSync(join(cwd,"before.pptx"));
  await expect(run("later.pptx",change)).rejects.toThrow();
},30000);
it("reconstructs a PDF in Word",async()=>{
  await run("source.pdf",{pages:pages(1)});
  await run("converted.docx",{source:"source.pdf"});
},30000);
it("renders a real PDF page thumbnail",async()=>{
  const {previewPdf}=await import("./preview.js");
  await run("thumb.pdf",{pages:pages(1)});
  const png=await previewPdf(readFileSync(join(cwd,"thumb.pdf")));
  expect(png.subarray(1,4).toString()).toBe("PNG");
},30000);
