# Instagram auto-reply worker

The worker receives signed Instagram DM webhooks, reads recent messages from that conversation, drafts a reply through AiMagic, and sends it through Meta when auto-reply is enabled. It runs as a separate Node process, including when the Maya desktop window is closed. The process and its public webhook need to remain reachable.

## Connect the account

1. Switch the Instagram account to Creator or Business. Set up a Meta developer app that supports **Instagram API with Instagram Login**. Obtain an Instagram User access token with `instagram_business_basic` and `instagram_business_manage_messages`, and get the professional account's ID and a Graph API version supported by the app. Complete any required access review. This worker uses the `graph.instagram.com` Instagram Login flow. [Meta's Instagram Login collection](https://www.postman.com/meta/instagram/folder/1z5vxzu/instagram-api-with-instagram-login)
2. Supply the environment variables below through the worker host's secret manager or process environment. The worker does not load credentials from Maya desktop Settings. Keep the access token valid using the Meta app's token lifecycle.
3. Start the worker on Node 24 with the repository's dependencies installed. Configure a reverse proxy with a trusted HTTPS certificate to route `/webhooks/instagram` to the worker. Use a persistent, private disk and one running worker per Instagram account. Configure the proxy to omit webhook query strings from access logs, since Meta's verification request contains the verification token.
4. Register that HTTPS URL and the matching verification token in the Meta app dashboard. Subscribe the app and account to the Instagram `messages` field. [Meta webhook setup](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-instagram/)
5. Dry-run with a fresh message from an account allowed by the Meta app's access level. The worker logs a fixed success message after generating a draft. When ready to allow live replies, set `COATCARD_INSTAGRAM_AUTO_REPLY=on` and restart the worker. Send a new test DM after restarting.

## Run from the repository root

```powershell
pnpm --filter @coatcard/desktop instagram:worker
```

| Environment variable | Value |
| --- | --- |
| `COATCARD_INSTAGRAM_ACCOUNT_ID` | Professional account ID used by Instagram Login |
| `COATCARD_INSTAGRAM_GRAPH_VERSION` | Graph version enabled for the Meta app, including the `v` prefix |
| `COATCARD_INSTAGRAM_ACCESS_TOKEN` | Instagram User access token |
| `COATCARD_INSTAGRAM_APP_SECRET` | App secret used to authenticate webhook deliveries |
| `COATCARD_INSTAGRAM_VERIFY_TOKEN` | Unique random verification token, at least 16 characters |
| `AIMAGIC_TOKEN` | Required AiMagic JWT from sign-in. Export it in the worker environment. |
| `AIMAGIC_BASE_URL` | Optional AiMagic backend URL (default `https://aimagicbackend.onrender.com`) |
| `COATCARD_MODELS` | Optional comma-separated model names. Omit to use backend routing. |
| `COATCARD_INSTAGRAM_AUTO_REPLY` | `off` by default. Set to `on` for live sends |
| `COATCARD_INSTAGRAM_HOST` and `COATCARD_INSTAGRAM_PORT` | Default to `127.0.0.1` and `8788` |
| `COATCARD_INSTAGRAM_DATA_DIR` | Private directory for the durable queue. Defaults to `~/.coatcard-desktop/instagram` |

## Operational behavior

- HTTP `GET /health` checks that the listener is up. Successful dry runs and sends are logged without DM text, access tokens or draft content.
- AiMagic receives up to 20 recent messages from the same conversation, including the latest text, within the configured context cap. The worker supports inbound text DMs and a 24-hour reply window. It skips echoes, messages superseded while drafting, and threads already answered.
- The database stores delivery IDs, sender IDs, timestamps and job status for up to seven days. The worker does not write messages or drafts into its database or Maya chat history.
- An ambiguous send is never retried automatically. Inspect Instagram before retrying manually. Jobs left in `sending` after interruption are also held to prevent duplicate sends.
