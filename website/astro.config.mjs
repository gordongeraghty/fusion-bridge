import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  site: "https://gordongeraghty.github.io",
  base: "/fusion-bridge",
  integrations: [
    starlight({
      title: "Fusion Bridge",
      description:
        "Zero-dependency Node.js 18+ stdio MCP router for local GPUs, cross-family critiques, and deterministic Layer-1 safety gates.",
      editLink: {
        baseUrl: "https://github.com/gordongeraghty/fusion-bridge/edit/main/website/",
      },
      logo: {
        src: "./src/assets/logo.svg",
        alt: "Fusion Bridge logo",
      },
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/gordongeraghty/fusion-bridge",
        },
      ],
      defaultLocale: "root",
      locales: {
        root: { label: "English", lang: "en" },
        es: { label: "Español", lang: "es" },
        fr: { label: "Français", lang: "fr" },
        ja: { label: "日本語", lang: "ja" },
        ko: { label: "한국어", lang: "ko" },
        "zh-cn": { label: "简体中文", lang: "zh-CN" },
      },
      expressiveCode: {
        defaultProps: {
          wrap: true,
        },
      },
      customCss: ["./src/styles/custom.css"],
      head: [
        {
          tag: "meta",
          attrs: {
            property: "og:image",
            content: "https://gordongeraghty.github.io/fusion-bridge/assets/social-preview-1280x640.png",
          },
        },
        {
          tag: "meta",
          attrs: { name: "twitter:card", content: "summary_large_image" },
        },
        {
          tag: "script",
          attrs: { type: "application/ld+json" },
          content: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "Fusion Bridge",
            applicationCategory: "DeveloperApplication",
            operatingSystem: "Windows, macOS, Linux",
            softwareVersion: "2.5.1",
            license: "https://opensource.org/licenses/MIT",
            url: "https://gordongeraghty.github.io/fusion-bridge/",
            codeRepository: "https://github.com/gordongeraghty/fusion-bridge",
            author: {
              "@type": "Person",
              name: "Gordon Geraghty",
              url: "https://gordongeraghty.com",
            },
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
          }),
        },
      ],
      sidebar: [
        {
          label: "Start Here",
          translations: {
            es: "Inicio",
            fr: "Commencer",
            ja: "はじめに",
            ko: "시작하기",
            "zh-CN": "开始使用",
          },
          items: [{ label: "Interactive Workbench", slug: "index" }],
        },
        {
          label: "Tutorials",
          translations: {
            es: "Tutoriales",
            fr: "Tutoriels",
            ja: "チュートリアル",
            ko: "튜토리얼",
            "zh-CN": "教程",
          },
          items: [
            { label: "Quick Start (5 Minutes)", slug: "tutorials/quick-start" },
            { label: "First Local GPU Offload", slug: "tutorials/first-local-offload" },
          ],
        },
        {
          label: "How-To Guides",
          translations: {
            es: "Guías prácticas",
            fr: "Guides pratiques",
            ja: "ハウツーガイド",
            ko: "사용 가이드",
            "zh-CN": "操作指南",
          },
          items: [
            { label: "Dashboard", slug: "guides/dashboard" },
            { label: "Provider Cookbook", slug: "guides/providers" },
            { label: "Community Recipes", slug: "guides/recipes" },
            { label: "Skills & Subagents", slug: "guides/skills-and-subagents" },
            { label: "Compute Adapters", slug: "guides/compute-adapters" },
            { label: "Troubleshooting", slug: "guides/troubleshooting" },
          ],
        },
        {
          label: "Reference",
          translations: {
            es: "Referencia",
            fr: "Référence",
            ja: "リファレンス",
            ko: "레퍼런스",
            "zh-CN": "参考手册",
          },
          items: [
            { label: "CLI & MCP Tools", slug: "reference/cli-and-tools" },
            { label: "Configuration Schema", slug: "reference/configuration" },
            { label: "Manifests & Packaging", slug: "reference/manifests-and-packaging" },
            { label: "Privacy Policy", slug: "reference/privacy" },
          ],
        },
        {
          label: "Explanation",
          translations: {
            es: "Explicación",
            fr: "Explications",
            ja: "解説",
            ko: "아키텍처 설명",
            "zh-CN": "原理解析",
          },
          items: [
            { label: "Architecture & Routing", slug: "explanation/architecture" },
            { label: "Security & Portability", slug: "explanation/security-and-portability" },
            { label: "Design Decisions & Benchmark", slug: "explanation/design-decisions-and-roadmap" },
          ],
        },
      ],
    }),
  ],
});
