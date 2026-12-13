import { useEffect, useState } from "react";
import type { Transport } from "../transport.js";
import { observeFilePilotRecovery, type FilePilotRecovery } from "../lib/filePilotRecovery.js";

export function useFilePilotRecovery(tp: Transport) {
  const [status, setStatus] = useState<FilePilotRecovery | null>(null);
  useEffect(() => observeFilePilotRecovery(tp, setStatus), [tp]);
  return status;
}
