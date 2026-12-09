/**
 * Env used for literal-value redaction of everything the sidecar prints. redactSecrets() masks the VALUE of every
 * secret-looking env var; two groups of non-secret values must be left alone or the UI shows "[redacted]" for them:
 *  - GMAIL_USER (the address is displayed in Connections; the app password is still masked),
 *  - npm_* variables set by npm/pnpm/npx (npm_config_local_prefix etc. equal the project/workspace path), unless the
 *    name itself looks like a credential (e.g. npm_config__authToken).
 */
const CRED_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)/i;

export function outputRedactionEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^GMAIL_USER$/i.test(k)) continue;
    if (/^npm_/i.test(k) && !CRED_NAME.test(k)) continue;
    out[k] = v;
  }
  return out;
}
