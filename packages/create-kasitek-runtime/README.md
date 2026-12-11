# create-kasitek-runtime

Scaffold a [KasiTek Runtime](https://github.com/Kasitek-Labs/runtime) agent.

```bash
npm create kasitek-runtime@latest my-agent
cd my-agent
npm install
npm run dev
```

The generated project includes:

- an agent with a `get_time` tool,
- an offline scripted model so the loop runs without an API key,
- an `.env.example` for switching to a live OpenAI-compatible model,
- Node.js 24+ and ESM defaults.

Pass a target directory to choose the folder name. The initializer refuses to overwrite a non-empty directory.

## Links

- [Runtime quickstart](https://github.com/Kasitek-Labs/runtime/blob/main/docs/guides/quickstart.md)
- [API reference](https://github.com/Kasitek-Labs/runtime/blob/main/docs/api/README.md)
- [Examples](https://github.com/Kasitek-Labs/runtime/tree/main/examples)

## License

Apache-2.0.
