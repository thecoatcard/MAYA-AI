import { AppProviders } from "./workbench/appContext.js";
import { Workbench } from "./workbench/Workbench.js";
import { AuthGate } from "./components/AuthGate.js";

/** App = long-lived state (transport, chat, tasks, voice, workspace, theme) + the workbench shell that lays out the panes. */
export function App() {
  return (
    <AuthGate>
      <AppProviders>
        <Workbench />
      </AppProviders>
    </AuthGate>
  );
}
