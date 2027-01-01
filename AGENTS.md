# AGENTS.md — nest-armwrestle

Guidelines for coding agents working in `gtracy/nest-armwrestle`.

## Stack & Runtime

- **Runtime:** Node.js **24** (TypeScript)
- **Platform:** Cloudflare Workers + Vite (`@cloudflare/vite-plugin`), Cloudflare CLI (`cf`)
- **Lint/Format:** Biome (`@biomejs/biome`)
- **Validation & Logging:** Zod, Pino
- **Tests:** Vitest (`@cloudflare/vitest-plugin`)

## Setup & Verification Commands

```bash
npm ci             # Install dependencies
npm run lint       # Biome lint & format check
npm run typecheck  # TypeScript check
npm test           # Run Vitest suite
npm run build      # Build production bundle
```

## Deploy & Branch Rules

- **Deploys:** Cloudflare Workers via `npx cf deploy` (targeting published **GitHub Release** triggers rather than bare tag pushes).
- **Branch discipline:** Always work on a feature branch and open a PR against `main`.

## Security & Code Conventions

- Validate external payloads with Zod and handle errors cleanly without leaking tokens or secrets.
- Run `npm run lint && npm run typecheck && npm test && npm run build` before opening a PR.
- Never commit `.env`, `.dev.vars`, OAuth secrets, or Cloudflare tokens.
- Always link PRs to the corresponding GitHub issue (`Closes #<n>`).
