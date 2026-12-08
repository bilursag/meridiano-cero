import '@testing-library/jest-dom/vitest'

// Tests never reach a real Redis: without these, lib/redis.ts falls back to Postgres (mocked).
for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) {
  delete process.env[name]
}
