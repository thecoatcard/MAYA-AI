/** Render the first page in the desktop sidecar using PDF.js's Node canvas. */
export async function previewPdf(bytes: Buffer, index=1, onCount?:(count:number)=>void): Promise<Buffer> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({data:new Uint8Array(bytes), maxImageSize:16_000_000, useSystemFonts:true});
  try {
    const doc=await task.promise;
    onCount?.(doc.numPages);
    const page=await doc.getPage(index);
    const original=page.getViewport({scale:1});
    const viewport=page.getViewport({scale:1200/Math.max(original.width,original.height)});
    type Surface = { canvas: HTMLCanvasElement & {toBuffer(type:string):Buffer}, context: CanvasRenderingContext2D };
    const factory = doc.canvasFactory as {create(w:number,h:number):Surface; destroy(surface:Surface):void};
    const target=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
    try {
      await page.render({canvas:target.canvas,canvasContext:target.context,viewport}).promise;
      return Buffer.from(target.canvas.toBuffer("image/png"));
    } finally {
      factory.destroy(target);
    }
  } finally {
    await task.destroy();
  }
}
