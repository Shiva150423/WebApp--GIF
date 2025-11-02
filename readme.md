# GIF Server (async) with AI metadata (Hugging Face free models)

Requirements:
- Node.js 18+
- FFmpeg installed (in PATH)
- Redis (e.g., `docker run -d -p 6379:6379 redis:7`)
- Optional: a free Hugging Face token (HF_API_TOKEN) to enable AI metadata. You can sign up at https://huggingface.co.

Install & run:
1. npm install
2. Start Redis (if not running): `docker run -d -p 6379:6379 redis:7`
3. Start worker: `HF_API_TOKEN=YOUR_TOKEN npm run worker`
4. Start server: `npm start`
5. Open http://localhost:3000

Environment variables:
- REDIS_HOST (default 127.0.0.1)
- REDIS_PORT (default 6379)
- HF_API_TOKEN (optional but required for AI metadata)
- HF_MODEL_ID (optional; default 'distilgpt2' — change to any open HF model)
- PORT (default 3000)

Notes:
- The worker saves final GIFs to `tmp/<jobId>/result.gif`. Express serves them at `/tmp/<jobId>/result.gif`.
- You may want to implement TTL cleanup of `tmp` directories in production.
- The HF free-tier has rate limits/queueing; for heavy usage consider a self-hosted model or batching.
