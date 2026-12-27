<div align="center">
  <p>
    <a href="../../README.md">English</a> |
    <a href="./README.zh-CN.md">简体中文</a> |
    <a href="./README.es.md">Español</a> |
    <strong>日本語</strong> |
    <a href="./README.ko.md">한국어</a> |
    <a href="./README.fr.md">Français</a>
  </p>
</div>

# Fusion Bridge (日本語ガイド)

Fusion Bridge は、Antigravity、Claude Code、Cursor (Grok Build)、Windsurf、Codex、OpenCode 向けのゼロ依存ローカル `stdio` MCP サーバーです（Windows、macOS、Linux 対応）。

日常的なサブタスクをローカルモデル（`llama-server`、Ollama、LM Studio、vLLM）にルーティングし、異なるモデルファミリー間でのレビューを実行し、外部送信前に Node.js コードでシークレット除去と `$0.00` 予算上限を強制します。

[インタラクティブドキュメント](https://gordongeraghty.github.io/fusion-bridge/ja/) | [ドキュメント一覧](../README.md) | [クイックスタート](../quick-start.md)

## 30秒セットアップ

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@latest"]
    }
  }
}
```

```bash
npx -y fusion-bridge@latest init
npx -y fusion-bridge@latest doctor --offline
```

## 主な MCP ツール

| 用途 | ツール | 概要 |
| :--- | :--- | :--- |
| GPU・ローカルサーバー確認 | `fusion_status` | ハードウェアと接続先を自動検出 |
| サブタスクの委任 | `fusion_delegate` | 明示的な契約付きでテキスト・画像タスクを実行 |
| クロスモデルレビュー | `fusion_critique` | 構造化 JSON 判定（`VERIFIED` / `REFUTED`）を返却 |
| 並列・直列バッチ処理 | `fusion_fanout` | 単一 GPU 環境では OOM 防止のため自動直列化 |
| 外部計算アダプター実行 | `fusion_dispatch` | CLI/HTTP アダプター設定時のみ有効化 |
