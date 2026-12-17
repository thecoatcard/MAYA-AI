# Connected apps through Composio

Sign in to AiMagic in the desktop app, then open **Settings → Connections → Connected apps via Composio**. Search for an app and select **Connect**. The authorization link opens in your browser. Return to CoatcardAi when authorization finishes: the marketplace checks connection status in the background without clearing displayed results. **Refresh connections** is still available for a manual check. The **Connected apps** group reflects the current search and loaded catalog pages; use **Search apps** or **Load more** to find more. Native AiMagic, GitHub, Notion, and Gmail connections remain available.

The assistant uses `composio_search` to find a relevant action, then `composio_execute` to run it. CoatcardAi shows the action and arguments for review before its first execution, including in **Allow all** mode. After an approved read-only action succeeds, it appears under **Reviewed read-only actions** in Settings. You can explicitly trust it for the current app session or require review again. CoatcardAi checks Composio's tool version and read-only metadata before each trusted execution. Write and destructive actions remain review gated. The connected account can be removed from the same Settings section.

The desktop app sends its saved AiMagic bearer token to protected `/v1/composio/*` routes. AiMagicBackend maps the verified account to a stable Composio user ID and holds `COMPOSIO_API_KEY` in its Render environment. Do not put this key in a desktop `.env`, the renderer, or source control.

Composio's Free plan limits and provider charges are separate from CoatcardAi. A plan limit response is shown as an error; retry after the plan resets or update the Composio plan.
