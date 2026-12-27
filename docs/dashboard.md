# Dashboard

The dashboard shows whether a model can run now, what you saved, and what was blocked. The pictures on this page use example data.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/telemetry-dashboard-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/telemetry-dashboard-light.svg">
  <img width="100%" alt="Dashboard Today page: a page menu on the left, model status, four cards, top models, and latest runs in the middle, and Preset, Quick offload, and Critique controls on the right" src="./assets/telemetry-dashboard-light.svg">
</picture>

## Open it

- **Antigravity:** open **Fusion Bridge** from the side-pane `+` menu or the left sidebar.
- **Other hosts that support MCP Apps:** ask your agent to call `fusion_status`. Whether the dashboard appears depends on your host and its version.
- **Terminal, or a host that cannot show it:** run `npx -y fusion-bridge@latest stats --session`. The local share can be different there, because `stats` also counts calls that were blocked or did not start. See [CLI and MCP reference](cli-reference.md).

## Pages

| Page | What it shows |
| :--- | :--- |
| **Today** | Whether a model can run now and what to do if not, savings, context kept out of your main model, how much ran on this PC, calls with a secret, top models, and the latest runs |
| **Models & GPU** | GPU memory, every model with its calls and savings, local servers, cloud keys, and what each service does with your data |
| **Runs & Critiques** | Up to 25 recent runs, filters, and starter prompts to copy into chat |
| **Safety & Policy** | Calls with a secret, blocked calls, rate limits, your current limits, what each preset allows, and the dashboard settings |

Select a run or a model to see its details. The dashboard shows the size of an answer, not the answer. The answer itself goes to your chat.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/dashboard-models-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/dashboard-models-light.png">
  <img width="100%" alt="Dashboard Models and GPU page: free GPU memory against the amount your setting needs, then all models with their status, calls, and savings, then local servers with Test buttons" src="./assets/dashboard-models-light.png">
</picture>

On the GPU memory bar, the mark labelled **needs** is your `min_free_vram_mib` setting. If less than that is free, Fusion Bridge does not start a local model, unless you set `vram_mib` for that model. Then it uses that value instead. See [Configuration](configuration.md).

## In a side pane

The layout changes with the width of the window:

| Width | Layout |
| :--- | :--- |
| 1100 px or more | Menu on the left, controls on the right |
| 760 to 1099 px | Menu on the left. **Offload** and **Critique** buttons at the bottom. Preset buttons on the **Today** page |
| Less than 760 px | One column, with the menu at the top and the same buttons at the bottom |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/dashboard-side-pane-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/dashboard-side-pane-light.png">
  <img width="390" alt="Dashboard in a narrow side pane: savings, model status, preset buttons, last run, and earlier runs in one column, with Offload and Critique buttons at the bottom" src="./assets/dashboard-side-pane-light.png">
</picture>

## What each status means

| Run status | Meaning |
| :--- | :--- |
| **Answered** | The model replied. Check the answer before you use it |
| **Blocked** | The call was stopped so a secret could not leave your computer |
| **Cancelled** | You or your host cancelled it |
| **No answer** | The call failed. Open the run to see the cause and the next step |

| Update label | Meaning |
| :--- | :--- |
| `Updated 5s ago` | Refresh is working |
| `Paused` | The dashboard is hidden |
| `Stale - 40s old` | The last refresh failed, so the numbers may be old |
| `Off - 14:05:10` | Auto-refresh is off. The time is the last update |
| `Not connected` | The page is not connected to an MCP host |

If a label does not go away, see [Troubleshooting](troubleshooting.md).

## Time range

Choose **Session**, **7 days**, or **All time**. If nothing has run in this session, the dashboard opens on **All time**. The figures use the latest 5,000 records in the ledger, and the daily bars cover the last 14 days. Savings are estimates.

## Buttons that ask your agent

The preset, offload, and critique buttons do not change anything themselves. Each one writes a chat request for you to review. Nothing is sent until you select **Send to chat**. If your host refuses the message, select **Copy text** and paste it into the chat.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/dashboard-review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/dashboard-review-light.png">
  <img width="316" alt="Quick offload with a task typed in, and a review box that shows the chat request above Send to chat and Cancel buttons" src="./assets/dashboard-review-light.png">
</picture>

- **Preset:** asks your agent to switch presets, back up the config file first, and keep your current spend limit. If your settings allow more than your preset does, the dashboard says so and offers a reset.
- **Quick offload:** asks your agent to run the task with `fusion_delegate` on a local model only.
- **Critique:** asks for a `fusion_critique` of your current changes on a local model only. Choose what to check: **Correctness**, **Security**, **Scope**, or **Made-up claims**. To repeat the checks from a past critique, open that run and select **Run a critique like this again**. It reviews your current changes, not the old ones.

If no local model can answer, the review box warns you before you send.

## Refresh

The dashboard refreshes every 10 seconds from the last hardware reading, so a refresh normally starts no GPU check or other process. It pauses while it is hidden.

Select **Refresh** to check the GPU and the servers again. On **Models & GPU**, select the **Test** button next to a local server to see if that server answers.

## Settings

The settings are at the bottom of **Safety & Policy**:

- **Price to compare against, per million tokens:** the main model price used to estimate savings. The default is `$3` in and `$15` out. The daily savings bars show only at this price.
- **Refresh by itself:** `Off`, `Every 5s`, `Every 10s`, or `Every 30s`.
- **Keyboard shortcuts:** `R` refreshes and `P` opens the starter prompts. Clear the box to turn them off.

These settings go back to their defaults when you open the dashboard again.

The dashboard starts dark and does not follow your host theme. Use the **Light** or **Dark** button to change it. Some hosts do not let the page save this choice.

## Update notice

An **Update available** banner appears when a newer version is on npm. After a successful check, it does not check again for 24 hours. If a check fails, it waits 1 hour before it tries again. It never runs in `local-only` or offline mode. If your host config uses `npx -y fusion-bridge@latest`, restart your host to update. If you installed with `npm install -g`, select **Copy command** and run it in a terminal. In some hosts, **Ask agent to update** writes a chat request for you to review. To turn off the check, set `FUSION_DISABLE_UPDATE_CHECK=1`. See [Configuration](configuration.md).
