import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PageToolbar } from "./PageToolbar.js";
import { ViewChrome } from "../workbench/views/parts.js";

describe("PageToolbar", () => {
  it("renders the page context and its actions in the shared toolbar", () => {
    const html = renderToStaticMarkup(createElement(PageToolbar, { title: "Artifacts", actions: createElement("button", { "aria-label": "Refresh" }, "Refresh") }));
    expect(html).toContain("page-toolbar");
    expect(html).toContain("<h1>Artifacts</h1>");
    expect(html).toContain('aria-label="Refresh"');
  });

  it("keeps an index view focused on navigation when it has no actions", () => {
    const html = renderToStaticMarkup(createElement(ViewChrome, { id: "memory", title: "Memory", children: createElement("button", null, "Project notes") }));
    expect(html).toContain('data-view="memory"');
    expect(html).toContain("Project notes");
    expect(html).not.toContain('role="toolbar"');
  });
});
