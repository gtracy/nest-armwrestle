# Contributing to Nest Armwrestle

Contributions, bug reports, and feature ideas are welcome!

## Local Setup

1. Fork and clone the repository.
2. Make sure you are on **Node.js 24+** (`node -v`).
3. Install dependencies:

   ```bash
   npm install
   ```

4. Run the verification suite before opening a PR:

   ```bash
   npm run lint
   npm run typecheck
   npm test
   npm run build
   ```

## Conventions

- **Formatting & Linting**: Enforced with [Biome](https://biomejs.dev/) (`npm run lint:fix`).
- **Logging**: Use `pino` (`src/lib/logger.ts`) with structured JSON context objects.
- **Remote API Calls**: Wrap all external `fetch()` and binding I/O calls in `try/catch` blocks with structured error logging.
- **Secrets**: Never commit `.dev.vars`, `.env`, or real credentials.
- **Tests**: Add unit tests under `test/unit/` for pure logic and real `workerd` integration tests under `test/integration/` for Worker / Durable Object behavior.
