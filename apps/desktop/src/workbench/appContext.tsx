import { createContext, useContext, useMemo, type ReactNode } from "react";
import { createTransport, type Transport } from "../transport.js";
import { TransportContext } from "../hooks/useTransport.js";
import { useChat } from "../hooks/useChat.js";
import { useMode } from "../hooks/useMode.js";
import { useJobs } from "../hooks/useJobs.js";
import { useTasks, useTaskInbox } from "../hooks/useTasks.js";
import { useCheckpoints } from "../hooks/useCheckpoints.js";
import { useVoice } from "../hooks/useVoice.js";
import { useTheme } from "../hooks/useTheme.js";
import { useWorkspace } from "../hooks/useWorkspace.js";

/** Everything the panes read. Chat state stays owned by `useChat` etc.; this only exposes it so panes need no prop drilling. */
export interface AppData {
  tp: Transport;
  theme: ReturnType<typeof useTheme>;
  chat: ReturnType<typeof useChat>;
  mode: ReturnType<typeof useMode>;
  jobs: ReturnType<typeof useJobs>;
  taskStore: ReturnType<typeof useTasks>;
  taskInbox: ReturnType<typeof useTaskInbox>;
  checkpoints: ReturnType<typeof useCheckpoints>;
  voice: ReturnType<typeof useVoice>;
  ws: ReturnType<typeof useWorkspace>;
}

const AppCtx = createContext<AppData | null>(null);

export function useApp(): AppData {
  const v = useContext(AppCtx);
  if (!v) throw new Error("useApp must be used inside <AppProviders>");
  return v;
}

/** Creates the transport and the long-lived app hooks (the former top half of App.tsx) and provides them. */
export function AppProviders({ children }: { children: ReactNode }) {
  const tp = useMemo(() => createTransport(), []);
  const theme = useTheme();
  const chat = useChat(tp);
  const mode = useMode(tp, chat.notice);
  const jobs = useJobs(tp);
  const taskStore = useTasks(tp);
  const taskInbox = useTaskInbox(tp);
  const checkpoints = useCheckpoints(tp);
  const voice = useVoice(tp, chat.addTranscript);
  const ws = useWorkspace(tp);
  const value: AppData = { tp, theme, chat, mode, jobs, taskStore, taskInbox, checkpoints, voice, ws };
  return (
    <TransportContext.Provider value={tp}>
      <AppCtx.Provider value={value}>{children}</AppCtx.Provider>
    </TransportContext.Provider>
  );
}
