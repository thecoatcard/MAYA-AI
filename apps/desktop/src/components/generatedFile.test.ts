import {createElement} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageList } from "./MessageList.js";
import { reduceTurns } from "../hooks/useTurns.js";
import { TransportContext } from "../hooks/useTransport.js";
import type { Transport } from "../transport.js";

it("shows preview and download actions for a completed render",()=>{
  const turnId="export";
  const rows=[{id:"example",path:"reports/brief.pdf",size:256,sha256:"a".repeat(64)}];
  let turns=reduceTurns({},"turn.start",{turnId});
  turns=reduceTurns(turns,"turn.progress",{turnId,phase:"artifact",message:"Saved",rows});
  turns=reduceTurns(turns,"turn.end",{turnId,outcome:"completed"});
  const html=renderToStaticMarkup(createElement(TransportContext.Provider,{value:{} as Transport},
    createElement(MessageList,{items:[{kind:"work",id:"row",turnId}],turns})));
  expect(html).toContain("reports/brief.pdf");
  expect(html).toContain("Download");
  expect(html).toContain("Preview file");
});
