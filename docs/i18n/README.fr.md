<div align="center">
  <p>
    <a href="../../README.md">English</a> |
    <a href="./README.zh-CN.md">简体中文</a> |
    <a href="./README.es.md">Español</a> |
    <a href="./README.ja.md">日本語</a> |
    <a href="./README.ko.md">한국어</a> |
    <strong>Français</strong>
  </p>
</div>

# Fusion Bridge (Guide en Français)

Fusion Bridge est un serveur MCP local via `stdio` sans dépendance d'exécution pour Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex et OpenCode sous Windows, macOS et Linux.

Il route les tâches courantes vers vos modèles locaux (`llama-server`, Ollama, LM Studio, vLLM), réalise des revues croisées entre familles de modèles et applique le masquage des secrets et un plafond de `$0.00` en code Node.js déterministe.

[Documentation interactive](https://gordongeraghty.github.io/fusion-bridge/fr/) | [Index de documentation](../README.md) | [Démarrage rapide](../quick-start.md)

## Installation en 30 secondes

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

## Outils principaux

| Tâche | Outil MCP | Rôle |
| :--- | :--- | :--- |
| Vérifier le GPU et les serveurs locaux | `fusion_status` | Détecte le matériel et les modèles disponibles |
| Déléguer une sous-tâche bornée | `fusion_delegate` | Exécute des tâches texte ou image avec contrat explicite |
| Auditer du code entre familles de modèles | `fusion_critique` | Retourne un verdict JSON structuré (`VERIFIED`, `REFUTED`) |
| Lancer des lots en parallèle ou en file | `fusion_fanout` | Sérialise sur un seul GPU pour éviter les erreurs OOM |
| Exécuter des adaptateurs externes | `fusion_dispatch` | Activé uniquement lorsqu'un adaptateur CLI ou HTTP est configuré |
