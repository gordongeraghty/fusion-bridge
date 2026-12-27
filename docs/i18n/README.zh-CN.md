<div align="center">
  <p>
    <a href="../../README.md">English</a> |
    <strong>简体中文</strong> |
    <a href="./README.es.md">Español</a> |
    <a href="./README.ja.md">日本語</a> |
    <a href="./README.ko.md">한국어</a> |
    <a href="./README.fr.md">Français</a>
  </p>
</div>

# Fusion Bridge (简体中文指南)

Fusion Bridge 是一个零运行时依赖的本地 `stdio` MCP 服务器，支持 Antigravity、Claude Code、Cursor (Grok Build)、Windsurf、Codex 和 OpenCode，可在 Windows、macOS 和 Linux 上运行。

它将日常子任务路由到本地模型（`llama-server`、Ollama、LM Studio、vLLM），执行跨模型家族的代码审查，并在请求离开本机前通过确定性 Node.js 代码执行密钥脱敏与 `$0.00` 预算限制。

[交互式文档与配置生成器](https://gordongeraghty.github.io/fusion-bridge/zh-cn/) | [完整文档目录](../README.md) | [快速开始](../quick-start.md)

## 30 秒安装

在您的 MCP 客户端配置中加入：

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

初始化并运行自检：

```bash
npx -y fusion-bridge@latest init
npx -y fusion-bridge@latest doctor --offline
```

## 核心工具

| 任务 | MCP 工具 | 说明 |
| :--- | :--- | :--- |
| 检查 GPU、本地服务和节省统计 | `fusion_status` | 自动探测 NVIDIA / Apple / AMD / CPU 资源与本地模型 |
| 委派有界子任务（文本与图片） | `fusion_delegate` | 支持 `accept` / `constraints` 契约与最多 2 次升级路由 |
| 跨模型对抗式代码审查 | `fusion_critique` | 输出结构化裁决（`VERIFIED` / `VERIFIED_WITH_CAVEATS` / `REFUTED`） |
| 并行或单卡串行批处理 | `fusion_fanout` | 云端并发执行，单 GPU 本地环境自动串行防 OOM |
| 调用外部计算适配器 | `fusion_dispatch` | 仅在配置了 CLI 或 HTTP 适配器后注册 |
