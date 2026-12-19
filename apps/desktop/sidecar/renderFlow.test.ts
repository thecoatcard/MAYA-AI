import {expect,it} from "vitest";
import {mkdtemp,rm,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {officeTools} from "@coatcard/tools-office";
import {trackArtifacts} from "./registry.js";
import {renderedFiles,downloadRender,previewArtifact} from "./artifactOps.js";
import {Rpc} from "./rpc.js";
import {Workspace} from "./workspace.js";
import {diskSessionStore} from "./sessions.js";

it("restores the right chat after restart, previews slides, downloads and isolates tasks",async()=>{
  const cwd=await mkdtemp(join(tmpdir(),"maya-flow-"));
  try {
    const owner="chat-a";
    const tools=trackArtifacts(officeTools,undefined,undefined,undefined,()=>owner);
    const run=async(name:string,input:unknown)=>{
      const tool=tools.find(t=>t.name===name)!;
      return tool.run(tool.schema.parse(input),{cwd});
    };
    const pages=[{title:"Intro",body:"First"},{title:"Closing",body:"Last"}];
    const deck=JSON.parse(await run("render_file",{path:"deck.pptx",pages,expected:2}));
    await run("create_docx",{path:"notes.docx",blocks:[{type:"paragraph",text:"Notes"}]});
    await run("render_file",{path:"book.pdf",pages,expected:2});
    await run("render_file",{source:"book.pdf",path:"framed.pdf",expected:2});
    await diskSessionStore.save(cwd,owner,[{role:"user",parts:[{type:"text",text:"Create files"}]},{role:"model",parts:[{type:"text",text:"Done"}]}]);
    const rpc=new Rpc({workspace:new Workspace({cwd,explicit:true}),sessions:diskSessionStore,
      makeAgent:()=>({history:[],send:async()=>""}),startVoice:async()=>{throw Error("Unexpected voice")}},()=>{});
    const response=await rpc.handle({method:"sessions.load",params:{id:owner}});
    expect(response.error).toBeUndefined();
    const cards=(response.result as any).messages.at(-1).files;
    expect(cards).toHaveLength(4);
    expect(await renderedFiles(cwd,"chat-b")).toEqual([]);
    for(const path of ["deck.pptx","framed.pdf"]){
      const preview=await rpc.handle({method:"artifacts.preview",params:{path,index:2}});
      expect(preview.result).toMatchObject({kind:"image",count:2});
    }
    const download=await rpc.handle({method:"artifacts.downloadRender",params:{id:deck.id,sha256:deck.sha256}});
    expect(Buffer.from((download.result as any).bytes,"base64")).toEqual(await readFile(join(cwd,"deck.pptx")));
    const task=trackArtifacts(officeTools,undefined,undefined,undefined,()=>"task-1").find(t=>t.name==="render_file")!;
    await task.run({path:"export.zip",files:[{path:"index.html",content:"Hello"}]},{cwd});
    const [zip]=await renderedFiles(cwd,"task-1");
    expect(zip!.path).toBe("export.zip");
    expect((await downloadRender(cwd,zip!.id,zip!.sha256)).bytes).toBeTruthy();
    await writeFile(join(cwd,"deck.pptx"),"bad");
    expect(await renderedFiles(cwd,owner)).toHaveLength(3);
    await expect(previewArtifact(cwd,"../bad")).rejects.toThrow();
  } finally {await rm(cwd,{recursive:true,force:true});}
},120000);

it("resumes interrupted multilingual reports without regenerating completed chapters",async()=>{
  const cwd=await mkdtemp(join(tmpdir(),"maya-resume-"));
  const draft=officeTools.find(t=>t.name==="draft_pdf_chapter")!;
  const assemble=officeTools.find(t=>t.name==="assemble_pdf_book")!;
  const chapters=Array.from({length:7},(_,i)=>"part"+i+".pdf-chapter.json");
  const text="नमस्ते Hello. Each section covers a different step in this example. Check the evidence and record the result for comparison with the next chapter.";
  try{
    for(const path of chapters){
      const blocks=Array.from({length:7},(_,i)=>[{type:"paragraph",text:text+" "+i},{type:"pagebreak"}]).flat();
      const args=draft.schema.parse({path,title:path,blocks});
      await draft.run(args,{cwd});
      expect(await draft.run(args,{cwd})).toMatch(/Reused/);
    }
    const output=assemble.schema.parse({path:"book.pdf",title:"Long report",chapters,layout:"report",expected:50});
    const stop=new AbortController();
    await expect(assemble.run(output,{cwd,signal:stop.signal,progress:()=>stop.abort()})).rejects.toThrow();
    const receipt=JSON.parse(await assemble.run(output,{cwd}));
    expect(receipt.count).toBe(50);
    expect(receipt.engine).toBe("chromium");
  }finally{await rm(cwd,{recursive:true,force:true});}
},120000);
