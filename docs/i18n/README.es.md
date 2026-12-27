<div align="center">
  <p>
    <a href="../../README.md">English</a> |
    <a href="./README.zh-CN.md">简体中文</a> |
    <strong>Español</strong> |
    <a href="./README.ja.md">日本語</a> |
    <a href="./README.ko.md">한국어</a> |
    <a href="./README.fr.md">Français</a>
  </p>
</div>

# Fusion Bridge (Guía en Español)

Fusion Bridge es un servidor MCP local por `stdio` sin dependencias de ejecución para Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex y OpenCode en Windows, macOS y Linux.

Enruta tareas rutinarias a modelos locales (`llama-server`, Ollama, LM Studio, vLLM), ejecuta críticas entre familias de modelos y aplica redacción de secretos y límites de presupuesto de `$0.00` en código Node.js antes de que nada salga de tu equipo.

[Documentación interactiva](https://gordongeraghty.github.io/fusion-bridge/es/) | [Índice de documentación](../README.md) | [Inicio rápido](../quick-start.md)

## Instalación en 30 segundos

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

## Herramientas principales

| Tarea | Herramienta MCP | Función |
| :--- | :--- | :--- |
| Revisar GPU, servidores locales y ahorros | `fusion_status` | Detecta hardware y modelos locales disponibles |
| Delegar subtareas acotadas | `fusion_delegate` | Ejecuta tareas de texto o imagen con contratos explícitos |
| Revisar código entre familias de modelos | `fusion_critique` | Devuelve veredictos JSON estructurados (`VERIFIED`, `REFUTED`) |
| Ejecutar lotes en paralelo o en cola | `fusion_fanout` | Serializa en una sola GPU para evitar errores OOM |
| Lanzar trabajos en adaptadores externos | `fusion_dispatch` | Se activa solo al configurar un adaptador CLI o HTTP |
