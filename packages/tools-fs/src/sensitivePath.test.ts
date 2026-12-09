import { describe, expect, it } from "vitest";
import { isSensitivePath } from "./safety.js";

describe("sensitive path policy", () => {
  it("denies credential and private key names, case insensitively and with Windows separators", () => {
    for (const p of [".env", ".env.local", "x/.ENV.production", "x/a.pem", "a.key", "a.p12", "a.pfx", "id_rsa", "id_ed25519_work", ".npmrc", ".pypirc", ".netrc", "credentials", ".git-credentials", ".aws/credentials", ".ssh/id_ed25519", ".ssh\\ID_RSA", "db.kdbx", "secrets.json", "x\\secrets.prod", "folder/../.env"]) expect(isSensitivePath(p), p).toBe(true);
  });
  it("allows documented examples, public keys and ordinary lookalikes", () => {
    for (const p of [".env.example", ".env.sample", ".env.template", ".ssh/id_ed25519.pub", "monkey.ts", "key.ts", "secretary.txt", "my-credentials.md"]) expect(isSensitivePath(p), p).toBe(false);
  });
});
