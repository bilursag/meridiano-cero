import type { Redis } from '@upstash/redis'

/**
 * An in-memory stand-in for the few Upstash commands the app uses, with the SDK's automatic JSON
 * (de)serialization. Tests mock '@/lib/redis' with redisModuleFor so `redis` and `tryRedis` behave
 * as in production against this fake (or as without Redis, when the client is null).
 */
export class FakeRedis {
  strings = new Map<string, string>()
  lists = new Map<string, string[]>()
  sets = new Map<string, Set<string>>()
  hashes = new Map<string, Map<string, string>>()
  /** Every command name called, in order: lets a test see what a request did. */
  calls: string[] = []
  failing = false

  private serialize(value: unknown) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }

  private deserialize(value: string | undefined) {
    if (value === undefined) return null
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }

  private record(name: string) {
    if (this.failing) throw new Error('Redis is down')
    this.calls.push(name)
  }

  private exists(key: string) {
    return this.strings.has(key) || this.lists.has(key) || this.sets.has(key) || this.hashes.has(key)
  }

  async get(key: string) {
    this.record('get')
    return this.deserialize(this.strings.get(key))
  }

  async mget(...keys: string[]) {
    this.record('mget')
    return keys.map((key) => this.deserialize(this.strings.get(key)))
  }

  async set(key: string, value: unknown, options?: { nx?: boolean; ex?: number }) {
    this.record('set')
    if (options?.nx && this.strings.has(key)) return null
    this.strings.set(key, this.serialize(value))
    return 'OK'
  }

  async del(...keys: string[]) {
    this.record('del')
    let count = 0
    for (const key of keys) {
      if (!this.exists(key)) continue
      count++
      this.strings.delete(key)
      this.lists.delete(key)
      this.sets.delete(key)
      this.hashes.delete(key)
    }
    return count
  }

  async expire() {
    this.record('expire')
    return 1
  }

  async rpush(key: string, ...values: unknown[]) {
    this.record('rpush')
    const list = this.lists.get(key) ?? []
    list.push(...values.map((value) => this.serialize(value)))
    this.lists.set(key, list)
    return list.length
  }

  async lrange(key: string, start: number, stop: number) {
    this.record('lrange')
    const list = this.lists.get(key) ?? []
    return list.slice(start, stop === -1 ? undefined : stop + 1).map((value) => this.deserialize(value))
  }

  async sadd(key: string, ...members: string[]) {
    this.record('sadd')
    const set = this.sets.get(key) ?? new Set<string>()
    for (const member of members) set.add(member)
    this.sets.set(key, set)
    return members.length
  }

  async smembers(key: string) {
    this.record('smembers')
    return [...(this.sets.get(key) ?? [])]
  }

  async hset(key: string, fields: Record<string, unknown>) {
    this.record('hset')
    const hash = this.hashes.get(key) ?? new Map<string, string>()
    for (const [field, value] of Object.entries(fields)) hash.set(field, this.serialize(value))
    this.hashes.set(key, hash)
    return Object.keys(fields).length
  }

  async hmget(key: string, ...fields: string[]) {
    this.record('hmget')
    const hash = this.hashes.get(key)
    if (!hash) return null
    return Object.fromEntries(fields.map((field) => [field, this.deserialize(hash.get(field))]))
  }

  async hgetall(key: string) {
    this.record('hgetall')
    const hash = this.hashes.get(key)
    if (!hash) return null
    return Object.fromEntries([...hash].map(([field, value]) => [field, this.deserialize(value)]))
  }

  async hdel(key: string, ...fields: string[]) {
    this.record('hdel')
    const hash = this.hashes.get(key)
    for (const field of fields) hash?.delete(field)
    if (hash && hash.size === 0) this.hashes.delete(key)
    return fields.length
  }

  /** Only the archive's trim script: LTRIM the list, then SREM the trip once the list is empty. */
  async eval(_script: string, keys: string[], args: string[]) {
    this.record('eval')
    const [listKey, setKey] = keys
    const list = (this.lists.get(listKey) ?? []).slice(Number(args[0]))
    if (list.length) this.lists.set(listKey, list)
    else {
      this.lists.delete(listKey)
      this.sets.get(setKey)?.delete(args[1])
    }
    return 1
  }

  /** multi() and pipeline(): queue the commands, run them in order on exec(). */
  private batch() {
    const queued: (() => Promise<unknown>)[] = []
    const proxy: Record<string, unknown> = {
      exec: async () => {
        const results = []
        for (const run of queued) results.push(await run())
        return results
      },
    }
    for (const name of ['set', 'del', 'expire', 'rpush', 'sadd', 'hset'] as const) {
      proxy[name] = (...args: unknown[]) => {
        queued.push(() => (this[name] as (...a: unknown[]) => Promise<unknown>)(...args))
        return proxy
      }
    }
    return proxy
  }

  multi() {
    return this.batch()
  }

  pipeline() {
    return this.batch()
  }
}

/** The '@/lib/redis' module, backed by whatever client `holder` points at when called. */
export function redisModuleFor(holder: { client: FakeRedis | null }) {
  return {
    get redis() {
      return holder.client as unknown as Redis | null
    },
    async tryRedis<T>(operation: (client: Redis) => Promise<T>): Promise<T | undefined> {
      if (!holder.client) return undefined
      try {
        return await operation(holder.client as unknown as Redis)
      } catch {
        return undefined
      }
    },
  }
}
