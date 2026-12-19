import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Tool } from "@coatcard/core";
import { resolveInside } from "@coatcard/tools-fs";
import { resolveSafeDocumentPath } from "./util.js";

import { resolveDocTheme, stripHexHash } from "./theme.js";

const rows = z.array(z.array(z.string()).min(1)).min(1);
const schema = z.object({
  path: z.string().min(1),
  parentId: z.string().uuid().optional(),
  source: z.string().optional(),
  replace: z.object({slide:z.number().int().positive(),find:z.string().min(1),text:z.string()}).optional(),
  accent: z.string().regex(/^[a-fA-F0-9]{6}$/).optional(),
  expected: z.number().int().positive().optional(),
  pages: z.array(z.object({ title: z.string().min(1), body: z.string(), table: rows.optional() })).min(1).optional(),
  sheets: z.array(z.object({ name:z.string().min(1), rows:z.array(z.array(z.union([z.string(),z.number(),z.boolean()])).min(1)).min(1) })).min(1).optional(),
  files: z.array(z.object({path:z.string(),content:z.string()})).min(1).optional(),
  content: z.string().optional(), rows: rows.optional(),
});
const receipt = z.object({engine:z.string(),warnings:z.array(z.string()).optional(),count:z.number().nullable(),sha256:z.string().length(64)});
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function runWorker(dir:string, spec:string, signal?:AbortSignal) {
  const binary = process.env.COATCARD_RENDER_BINARY;
  const script = fileURLToPath(new URL("../worker/render.py", import.meta.url));
  const child = spawn(binary || (process.platform==="win32"?"python":"python3"), binary?[]:["-I",script],
    { cwd:dir, env:{...process.env,TMPDIR:dir,TEMP:dir,TMP:dir}, windowsHide:true, timeout:120000, signal });
  let stdout="", stderr="";
  child.stdout.on("data", data=>stdout+=data);
  child.stderr.on("data", data=>stderr+=data);
  await new Promise<void>((resolve,reject)=>{
    child.once("error",reject);
    child.stdin.once("error",reject);
    child.once("close",code=>code===0?resolve():reject(new Error(stderr.slice(-600)||"File renderer interrupted")));
    child.stdin.end(spec);
  });
  return receipt.parse(JSON.parse(stdout));
}

export const renderFile: Tool<z.infer<typeof schema>> = {
  name:"render_file", risk:"write", schema, touches: args=>[args.path],
  description:"Create a new verified workspace file. PDF/DOCX/PPTX use pages [{title,body,table?}] (one slide per page, no PPTX tables). XLSX uses sheets with rectangular rows. CSV uses rows. HTML, TXT, JSON and MD use content. ZIP uses files with relative paths and text content. expected checks PDF pages, slides or total rows including headers. Never overwrites. Revise a prior file by parentId with a new path. For PPTX use source path or parentId plus replace {slide,find,text} to change a single text run. For PDF redesign or PDF to DOCX conversion provide source PDF with no pages. PDF redesign keeps the original page content within a new frame. PDF to Word uses extracted text.",
  async run(args,{cwd,signal,progress,artifactOwner}) {
    const spec = schema.parse(args);
    const format = extname(spec.path).slice(1).toLowerCase();
    if (!/^(pdf|pptx|docx|xlsx|csv|zip|md|txt|html|json)$/.test(format)) throw Error("Unsupported file extension");
    const field = ["pdf","docx","pptx"].includes(format)?"pages":format==="xlsx"?"sheets":format==="zip"?"files":format==="csv"?"rows":"content";
    if(spec.parentId) {
      if(spec.source) throw Error("Use either parentId or source");
      const file=await resolveInside(cwd,".coatcard/renders/"+spec.parentId+".json");
      const parent=JSON.parse(await readFile(file,"utf8"));
      const prior=schema.parse(parent.spec);
      const original=await resolveSafeDocumentPath(cwd,prior.path);
      if(hash(await readFile(original))!==parent.result.sha256) throw Error("Original has changed");
      spec.accent ??= prior.accent;
      if(!spec.replace && field==="pages" && !spec.pages && prior.pages) spec.pages=prior.pages;
      else if(spec.replace || spec[field]===undefined) spec.source=prior.path;
    }
    if (spec.source) {
      const ext=extname(spec.source).toLowerCase();
      if (!(ext===".pptx" && format==="pptx" && spec.replace || ext===".pdf" && ["docx","pdf"].includes(format))) throw Error("Unsupported input conversion");
      if(spec.pages) throw Error("Specify either pages or a source");
    } else if(spec.replace) throw Error("Missing presentation source");
    if (!spec.source && spec[field]===undefined) throw Error("Missing "+field);
    const output = await resolveSafeDocumentPath(cwd,spec.path);
    spec.accent ??= stripHexHash((await resolveDocTheme(cwd)).colors.primary);
    const payload = JSON.stringify({...spec,format,version:1});
    if(Buffer.byteLength(payload)>16*1024*1024) throw Error("Split large requests into chapters");
    const id = randomUUID();
    const scratch=await resolveInside(cwd,".coatcard/renders");
    await mkdir(scratch,{recursive:true});
    const dir = await mkdtemp(join(scratch,"work-"));
    const stage = join(dirname(output),"."+id+".tmp");
    try {
      progress?.("render","Generating "+format.toUpperCase());
      if(spec.source) {
        const input=await resolveSafeDocumentPath(cwd,spec.source);
        const bytes=await readFile(input);
        if(bytes.length>64*1024*1024) throw Error("Upload too large");
        await writeFile(join(dir,"input"),bytes);
      }
      const result = await runWorker(dir,payload,signal);
      progress?.("verify","Checking output integrity");
      const bytes = await readFile(join(dir,"result."+format));
      if (!bytes.length || hash(bytes)!==result.sha256) throw Error("File integrity check failed");
      signal?.throwIfAborted();
      await mkdir(dirname(output),{recursive:true});
      await writeFile(stage,bytes,{flag:"wx"});
      const manifest=await resolveInside(cwd,".coatcard/renders/"+id+".json");
      await mkdir(dirname(manifest),{recursive:true});
      await writeFile(manifest,JSON.stringify({id,owner:artifactOwner,createdAt:Date.now(),size:bytes.length,spec:JSON.parse(payload),result}),{flag:"wx",mode:0o600});
      try {
        signal?.throwIfAborted();
        await link(stage,output);
      } catch (error) {
        await rm(manifest,{force:true});
        throw error;
      }
      progress?.("artifact", "Saved "+spec.path, [{id,path:spec.path,size:bytes.length,sha256:result.sha256}]);
      return JSON.stringify({id,path:spec.path,...result});
    } finally {
      await rm(stage,{force:true}).catch(()=>{});
      await rm(dir,{recursive:true,force:true});
    }
  }
};

export async function previewSlide(cwd:string, path:string, index:number) {
  const root=await resolveInside(cwd,".coatcard/renders");
  await mkdir(root,{recursive:true});
  const dir=await mkdtemp(join(root,"preview-"));
  try {
    const input=await resolveSafeDocumentPath(cwd,path);
    await writeFile(join(dir,"input"),await readFile(input));
    const result=await runWorker(dir,JSON.stringify({version:1,format:"preview",accent:"184260",index}));
    const bytes=await readFile(join(dir,"result.preview"));
    if(hash(bytes)!==result.sha256) throw Error("Invalid preview");
    return {bytes,count:result.count};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
