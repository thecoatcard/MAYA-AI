export interface AiMagicQuota {
  plan: string;
  used_today: number;
  limit: number | null;
  remaining: number | null;
  reset_in_seconds: number | null;
  usage_measured?: boolean;
}

export interface AuthSession {
  authenticated: boolean;
  email: string | null;
  role: string | null;
  plan: string | null;
  baseUrl: string;
  quota: AiMagicQuota | null;
  quotaScope?: string;
  sessionReason?: "expired" | "superseded" | "invalid" | "account-unavailable";
  verification?: "signed-out" | "unverified" | "denied" | "verified";
  sidecarSync?: "ready" | "pending";
  expired?: boolean;
  offline?: boolean;
}

export type LiveSetupReason = "sign-in" | "storage" | "storage-unreadable" | "unavailable" | "renewal-unknown" | "renewal-expired" | "renewal-needed" | "account-denied" | "revoked" | "gateway-unavailable" | "check-failed";

export interface LiveSetupStatus {
  enrollment?: "not_enrolled" | "enrolled" | "revoked" | "unavailable";
  available: boolean;
  enrolled: boolean;
  canReenroll?: boolean;
  canRecover?: boolean;
  reason?: LiveSetupReason;
  error?: string;
}

export type BackendCompatibility =
  | { state: "not-reported" }
  | { state: "incompatible"; version: number }
  | { state: "recognized"; version: number; nativeLiveEnrollment: boolean };

export interface AuthApi {
  status(): Promise<AuthSession>;
  /** Optional additive bridge; only call in response to an explicit About check. */
  checkBackendCompatibility?(): Promise<BackendCompatibility>;
  requestOtp(req: { email: string; baseUrl?: string }): Promise<{ ok: boolean; email?: string; message?: string; error?: string; code?: string; retryAt?: number }>;
  verifyOtp(req: { email: string; otp: string; referralCode?: string; baseUrl?: string }): Promise<{ ok: boolean; session?: AuthSession; message?: string; error?: string; code?: string }>;
  logout(): Promise<{ ok: boolean; session?: AuthSession; warning?: string; error?: string }>;
  quota(scope: string): Promise<{ ok: boolean; quota?: AiMagicQuota; error?: string; code?: string }>;
  liveStatus?(): Promise<LiveSetupStatus>;
  liveEnroll?(): Promise<{ ok: boolean; error?: string; cancelled?: boolean }>;
  livePrepare?(): Promise<{ ok: boolean; reason?: LiveSetupReason | "not-enrolled"; error?: string }>;
  liveCancel?(): Promise<void>;
  onRemoteLogoutWarning?(cb: (status: "unconfirmed") => void): () => void;
  onSessionChanged(cb: (session: AuthSession) => void): () => void;
}

export function getAuthApi(): AuthApi | null {
  const a = typeof window !== "undefined" ? (window as any).coatcard?.auth : undefined;
  return a && typeof a.status === "function" && typeof a.requestOtp === "function" && typeof a.verifyOtp === "function" && typeof a.logout === "function"
    ? (a as AuthApi)
    : null;
}

export function dailyQuotaMeasured(quota: AiMagicQuota, role: string | null | undefined): boolean {
  if (typeof quota.usage_measured === "boolean") return quota.usage_measured;
  // Old Backends use zero as a placeholder for their unlimited staff bypass.
  return !(quota.limit === null && [quota.plan, role].some((value) => value === "admin" || value === "owner"));
}

export function formatResetTime(seconds: number | null | undefined): string {
  if (!seconds || !Number.isSafeInteger(seconds) || seconds <= 0) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds % 3600 / 60);
  const s = seconds % 60;
  return [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join(" ");
}
