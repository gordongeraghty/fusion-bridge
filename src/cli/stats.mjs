import { loadConfig } from "../contracts/config_schema.mjs";
import { createLedger } from "../observability/ledger.mjs";

function formatCompactTokens(tokens) {
  const n = Number(tokens) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function renderBar(count, maxCount, width = 10) {
  if (maxCount <= 0 || count <= 0) return " ".repeat(width);
  const filled = Math.max(1, Math.round((count / maxCount) * width));
  return `${"#".repeat(filled)}${".".repeat(Math.max(0, width - filled))}`;
}

export function formatStatsText(stats, options = {}) {
  const label = options.label || "All-Time Ledger";
  const lines = [
    `Fusion Bridge · ${label} (${stats.ledger_path || "~/.config/fusion-bridge/ledger.jsonl"})`,
    "----------------------------------------------------------------------------",
    `  Estimated Saved:   $${Number(stats.total_estimated_savings_usd || 0).toFixed(2)}   (actual spend: $${Number(stats.total_estimated_cost_usd || 0).toFixed(2)} | frontier baseline: $${Number(stats.total_frontier_baseline_usd || 0).toFixed(2)})`,
    `  Context Avoided:   ${stats.context_avoided_pct ?? 0}%   (${formatCompactTokens(stats.context_tokens_avoided)} tokens kept out of host prompt)`,
    `  Local Share:       ${stats.local_share_pct ?? 0}%   (${stats.local_calls ?? 0} local / ${stats.cloud_calls ?? 0} cloud | avg latency: ${stats.avg_latency_ms ?? 0}ms)`,
    `  Layer-1 Safety:    ${stats.redactions_applied_total ?? 0} redacted | ${stats.secrets_blocked_total ?? 0} blocked | ${stats.rate_limit_hits_total ?? 0} 429s`,
    "",
  ];

  const models = Array.isArray(stats.by_model) ? stats.by_model : [];
  if (models.length === 0) {
    lines.push("Models Used: none recorded yet.");
  } else {
    lines.push(`Models Used (${stats.total_calls} calls)`);
    const maxCalls = Math.max(...models.map((m) => m.calls), 1);
    for (const m of models) {
      const name = `${m.backend_id} · ${m.model}`.slice(0, 30).padEnd(30, " ");
      const tag = `[${m.tier} · ${m.locality}]`.padEnd(16, " ");
      const bar = renderBar(m.calls, maxCalls, 10);
      const tok = formatCompactTokens((m.prompt_tokens || 0) + (m.completion_tokens || 0)).padStart(7, " ");
      const callsStr = `${m.calls} call${m.calls === 1 ? "" : "s"}`.padStart(9, " ");
      const savedStr = `+$${Number(m.estimated_savings_usd || 0).toFixed(2)}`;
      lines.push(`  ${name} ${tag} ${bar} ${callsStr} ${tok} tok  ${savedStr}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function runStats({
  session = false,
  all = false,
  days = null,
  json = false,
  configPath,
  env = process.env,
  stdout = process.stdout,
  ledger: providedLedger = null,
} = {}) {
  const activeConfig = loadConfig({ env, ...(configPath ? { configPath } : {}) });
  const ledger = providedLedger || createLedger({ env });

  let targetSessionId = null;
  let label = "All-Time Ledger";

  if (session && !all) {
    const newestSession =
      typeof ledger.getLatestSessionId === "function" ? ledger.getLatestSessionId() : null;
    if (newestSession) {
      targetSessionId = newestSession;
      label = `Session ${newestSession}`;
    } else {
      label = "Latest Session (none recorded)";
    }
  } else if (!all && typeof days === "number" && Number.isFinite(days) && days > 0) {
    label = `Last ${days} Day(s)`;
  }

  let stats;
  if (session && !all && !targetSessionId) {
    const { session_id: _unusedSentinel, ...emptyStats } = ledger.getSessionStats({
      sessionId: "__no_session_recorded__",
    });
    stats = {
      ...emptyStats,
      ledger_path: ledger.ledgerPath,
    };
  } else {
    stats = {
      ...ledger.getSessionStats({
        sessionId: targetSessionId,
        days: !session && !all ? days : null,
      }),
      ledger_path: ledger.ledgerPath,
    };
  }

  const payload = {
    ok: true,
    active_preset: activeConfig.active_preset,
    privacy_mode: activeConfig.privacy_mode,
    scope: session && !all ? "session" : !all && days ? `days:${days}` : "all",
    ...stats,
  };

  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(formatStatsText(payload, { label }));
  }

  return payload;
}
