/** Extract only safe filenames, never the fenced file contents, from composer attachment preambles. */
export function splitAttachments(text: string): { files: string[]; body: string } {
  const files: string[] = [];
  let body = text;
  for (;;) {
    const head = /^Attached file ([^\r\n]{1,512}):\n(\x60{3,})\n/.exec(body);
    if (!head) break;
    const delimiter = "\n" + head[2]!;
    let close = body.indexOf(delimiter, head[0].length);
    while (close >= 0 && close + delimiter.length !== body.length && body.slice(close + delimiter.length, close + delimiter.length + 2) !== "\n\n") {
      close = body.indexOf(delimiter, close + delimiter.length);
    }
    if (close < 0) break;
    const name = head[1]!.replace(/[\u0000-\u001f\u007f]/g, "").split(/[\\/]/).at(-1)?.trim();
    if (name) files.push(name);
    body = body.slice(close + delimiter.length).replace(/^\n\n/, "");
  }
  return { files, body };
}
