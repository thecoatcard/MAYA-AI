import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  message: "",
  confirm: false,
  reindex: vi.fn(),
  actions: new Map<string, () => void>(),
  focus: vi.fn(), refs: [] as {current: unknown}[], index: 0, layouts: [] as (() => void)[],
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useRef: () => state.refs[state.index++] ??= {current:null},
  useLayoutEffect: (fn: () => void) => { state.layouts.push(fn); },
  useState: () => [state.confirm, (next: boolean) => { state.confirm = next; }],
}));
vi.mock("../../hooks/useWorkspaceIndex.js", () => ({
  canReindex: () => true,
  useWorkspaceIndex: () => ({
    status: { state: "idle", mode: "lexical", message: state.message },
    loading: false,
    reindex: state.reindex,
  }),
}));
vi.mock("./ui.js", () => ({
  Group: ({ children }: { children: ReactNode }) => {
    function capture(node: ReactNode): void {
      if (Array.isArray(node)) return node.forEach(capture);
      if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
      const { children, onClick } = node.props;
      const ref = (node.props as {ref?: {current: unknown}}).ref;
      if (ref) ref.current = { disabled: false, focus: () => state.focus(children) };
      if (node.type === "button" && typeof children === "string" && onClick) {
        state.actions.set(children, onClick);
      }
      capture(children);
    }
    if (isValidElement(children) && typeof children.type === "function") {
      const content = (children.type as (props: unknown) => ReactNode)(children.props);
      capture(content);
      return content;
    }
    return children;
  },
}));
import { WorkspaceIndex } from "./WorkspaceIndex.js";

function render() {
  state.actions.clear(); state.index = 0; state.layouts = [];
  const markup = renderToStaticMarkup(createElement(WorkspaceIndex, { cwd: "/fixture", changing: false }));
  state.layouts.forEach(fn => fn());
  return markup;
}

it("renders incompatible or unavailable status and the explicit rebuild entry point", () => {
  for (const message of [
    "Stored vectors do not match the current AI Magic Backend embedding space.",
    "AI Magic Backend is unavailable. Sign in or try again later.",
  ]) {
    state.message = message;
    const markup = render();
    expect(markup).toContain(message);
    expect(markup).toContain("Using keyword search as a fallback.");
    expect(markup).toContain("Rebuild semantic index");
    expect(markup).not.toContain("Confirm rebuild");
  }
});

it("discloses egress and requires confirmation, while cancel sends nothing", () => {
  render();
  state.actions.get("Rebuild semantic index")!();
  const disclosure = render();
  expect(disclosure).toContain("Eligible workspace text will be sent to AI Magic Backend");
  expect(disclosure).toContain("the existing index is kept");
  expect(state.focus).toHaveBeenLastCalledWith("Cancel");
  expect(state.reindex).not.toHaveBeenCalled();
  state.actions.get("Cancel")!();
  expect(render()).not.toContain("Confirm rebuild");
  expect(state.reindex).not.toHaveBeenCalled();

  state.actions.get("Rebuild semantic index")!();
  render();
  state.actions.get("Confirm rebuild")!();
  expect(state.reindex).toHaveBeenCalledExactlyOnceWith(true);
  expect(render()).not.toContain("Confirm rebuild");
});
