import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DesktopStartup } from "./components/DesktopStartup.js";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { layoutStore } from "./lib/layout/store.js";
import { bindDensity } from "./lib/layout/density.js";
import { prefsStore } from "./lib/workbench/prefs.js";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./styles/workbench.css";
import "./styles/panels.css";
import "./styles/sidebar.css";
import "./styles/chat.css";
import "./styles/markdown.css";
import "./styles/math.css";
import "./styles/pages.css";
import "./styles/email.css";
import "./styles/modes.css";
import "./styles/motion.css";
import "./styles/features.css";
import "./styles/extensions.css";
import "./styles/appearance.css";
import "./styles/composerMenu.css";
import "./styles/images.css";
import "./styles/settings.css";
import "./styles/errors.css";
import "./styles/ui.css";
import "./styles/studio.css";
import "./styles/spatial.css";
// Settings > General > Startup: "always start in Chat" overrides the remembered activity.
bindDensity(layoutStore); // data-density on <html> from the stored layout (comfortable by default)
if (prefsStore.get().startPage === "chat") layoutStore.setActive("chat");
// `?strict=1` renders under React.StrictMode so effect idempotency can be checked by hand.
const strict = /[?&]strict=1\b/.test(location.search);
// `?ui=1` (dev server only; the branch is dead code in production builds): the primitives showcase, in its own lazy chunk.
const showcase = import.meta.env.DEV && /[?&]ui=1/.test(location.search);
const tree = <ErrorBoundary scope="root" name="App"><><DesktopStartup /><App /></></ErrorBoundary>;
const root = createRoot(document.getElementById("root")!);
if (showcase) void import("./ui/showcase/Showcase.js").then((m) => root.render(<m.Showcase />));
else root.render(strict ? <StrictMode>{tree}</StrictMode> : tree);
