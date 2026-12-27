<div align="center">
  <p>
    <a href="../../README.md">English</a> |
    <a href="./README.zh-CN.md">简体中文</a> |
    <a href="./README.es.md">Español</a> |
    <a href="./README.ja.md">日本語</a> |
    <strong>한국어</strong> |
    <a href="./README.fr.md">Français</a>
  </p>
</div>

# Fusion Bridge (한국어 가이드)

Fusion Bridge는 Windows, macOS, Linux에서 Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex, OpenCode와 함께 동작하는 무의존성 로컬 `stdio` MCP 서버입니다.

일상적인 하위 작업을 로컬 모델(`llama-server`, Ollama, LM Studio, vLLM)로 라우팅하고, 서로 다른 모델 패밀리 간 코드 리뷰를 수행하며, 결정론적 Node.js 코드로 시크릿 마스킹과 `$0.00` 예산 상한을 적용합니다.

[대화형 문서 및 설정 빌더](https://gordongeraghty.github.io/fusion-bridge/ko/) | [문서 허브](../README.md) | [빠른 시작](../quick-start.md)

## 30초 설치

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

## 핵심 도구

| 작업 | MCP 도구 | 설명 |
| :--- | :--- | :--- |
| GPU 및 로컬 서버 확인 | `fusion_status` | 하드웨어 여유 공간과 로컬 백엔드 탐색 |
| 제한된 하위 작업 위임 | `fusion_delegate` | 명시적 계약 기반 텍스트 및 이미지 작업 처리 |
| 교차 모델 코드 검증 | `fusion_critique` | 구조화된 JSON 판정(`VERIFIED`, `REFUTED`) 반환 |
| 병렬 또는 단일 GPU 직렬 배치 | `fusion_fanout` | 단일 GPU OOM 방지를 위한 안전한 큐잉 |
| 외부 컴퓨팅 어댑터 실행 | `fusion_dispatch` | CLI/HTTP 어댑터가 설정된 경우에만 등록 |
