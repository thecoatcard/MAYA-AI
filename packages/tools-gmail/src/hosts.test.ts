import { describe, expect, it } from "vitest";
import { createImap, createSmtp } from "./index.js";

const base = { user: "me@example.com", appPassword: "abcd efgh ijkl mnop" };

describe("mail hosts", () => {
  it("defaults stay Gmail (imap.gmail.com:993 TLS, smtp.gmail.com:465 TLS)", () => {
    const imap: any = createImap(base);
    expect(imap.options.host).toBe("imap.gmail.com");
    expect(imap.options.port).toBe(993);
    expect(imap.options.secure).toBe(true);
    const smtp: any = createSmtp(base);
    expect(smtp.options.host).toBe("smtp.gmail.com");
    expect(smtp.options.port).toBe(465);
    expect(smtp.options.secure).toBe(true);
  });
  it("custom hosts/ports: 993/465 implicit TLS, 143/587 STARTTLS", () => {
    const imap: any = createImap({ ...base, imapHost: "mail.example.org", imapPort: 143 });
    expect(imap.options).toMatchObject({ host: "mail.example.org", port: 143, secure: false });
    const smtp: any = createSmtp({ ...base, smtpHost: "smtp.office365.com", smtpPort: 587 });
    expect(smtp.options).toMatchObject({ host: "smtp.office365.com", port: 587, secure: false, requireTLS: true });
  });
});
