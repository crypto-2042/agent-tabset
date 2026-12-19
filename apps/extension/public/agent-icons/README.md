# Agent marks

Local copies of the connected agent's own mark, used only to identify that agent in
the Task card. They are not loaded at runtime.

- `claude.png`: Claude mark, `https://claude.ai/favicon.ico` (retrieved 2026-11-30).
- `codex.png`: OpenAI mark, `https://openai.com/favicon.ico` (retrieved 2026-11-30);
  Codex is an OpenAI product.
- `dsh.png`: DeepSeek Harness application icon from the installed
  `DeepSeek Harness.app/Contents/Resources/icon.png`.
- `workbuddy.png`: WorkBuddy mark from the installed `WorkBuddy.app/Contents/Resources/icon.icns`.
- `cursor.png`: Cursor mark, `https://cursor.com/favicon.ico` (retrieved 2026-11-30).

- `codebuddy.svg` and `qoder.svg` are the color variants from
  [Lobe Icons](https://github.com/lobehub/lobe-icons), package
  `@lobehub/icons-static-svg@1.107.0`. The OpenCode path in
  `entrypoints/sidepanel/agent-icon.tsx` uses the same package's `opencode.svg`.
  See [MIT license](LOBE-LICENSE.txt).
- `zcode.png` is the [ZCode site icon](https://zcode.z.ai/favicon-48x48.png?v=20260707-transparent).

The marks remain the property of their owners. Additional mainstream AI agent glyphs
(Gemini CLI, Antigravity, Windsurf, GitHub Copilot, Cline, Roo Code, Zed,
Aider, Amp, Kiro, Trae, Qwen Code, Augment, JetBrains AI, Continue, Goose, Warp, Manus,
OpenClaw) and the unknown-agent fallback glyph in `entrypoints/sidepanel/agent-icon.tsx`
are drawn locally as inline monochrome SVGs with no runtime network requests.
