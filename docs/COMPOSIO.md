# Connected apps through Composio

Sign in to AiMagic in the desktop app, then open **Settings → Connections → Connected apps via Composio** or ask Maya to use a connected app directly in chat.

- **In-chat connection**: The assistant checks your current status with `composio_connections`. If an app is disconnected (`connected: false` and `isNoAuth: false`), it calls `composio_connect` to show an in-chat Connect card, opens the `https://` authorization link in your browser, and automatically continues your request once authorization completes.
- **Settings**: Search for an app and select **Connect**, finish authorizing in your browser, and select **Refresh connections** if needed. Connected accounts can be removed from the same Settings section. Native AiMagic, GitHub, Notion, and Gmail connections remain available.

The assistant uses `composio_search` to find a relevant action, then `composio_execute` to run it:

- **Manual mode**: CoatcardAi shows the action and arguments for review before execution. After an approved read-only action succeeds, it appears under **Reviewed read-only actions** in Settings, where you can trust it for the current app session or require review again. CoatcardAi checks Composio's tool version and read-only metadata before each trusted execution; write and destructive actions always prompt in Manual mode.
- **Auto-edit & Allow all modes**: Authorized Composio actions (both read and write) run automatically without approval prompts.
- **Plan mode**: Read-only; untrusted or write Composio actions are blocked until you exit Plan mode.

The desktop app sends its saved AiMagic bearer token to protected `/v1/composio/*` routes. AiMagicBackend maps the verified account to a stable Composio user ID and holds `COMPOSIO_API_KEY` in its Render environment. Do not put this key in a desktop `.env`, the renderer, or source control.

Composio's Free plan limits and provider charges are separate from CoatcardAi. A plan limit response is shown as an error; retry after the plan resets or update the Composio plan.
