# KasiTek Runtime starter

A minimal agent built with [`@kasitek/runtime`](https://www.npmjs.com/package/@kasitek/runtime).

## Run it

```bash
npm install
npm run dev
```

Without an `OPENAI_API_KEY` the starter runs offline with a scripted model, so you can see the full tool-call loop immediately.

For a live model, create a `.env` file:

```bash
cp .env.example .env
# add OPENAI_API_KEY=...
```

Then run `npm run dev` again, or pass a prompt:

```bash
npm run dev -- "What time is it in Tokyo?"
```

## What is here

- `index.mjs` — creates a runtime, defines a `get_time` tool, and runs one prompt.
- `.env.example` — provider key and model configuration.
- `package.json` — scripts and the runtime dependency.

## Next steps

- [Quickstart](https://github.com/Kasitek-Labs/runtime/blob/main/docs/guides/quickstart.md)
- [API reference](https://github.com/Kasitek-Labs/runtime/blob/main/docs/api/README.md)
- [Examples](https://github.com/Kasitek-Labs/runtime/tree/main/examples)

To add TypeScript, install `typescript` and `tsx`, rename `index.mjs` to `index.ts`, and change the scripts to `tsx index.ts`.
