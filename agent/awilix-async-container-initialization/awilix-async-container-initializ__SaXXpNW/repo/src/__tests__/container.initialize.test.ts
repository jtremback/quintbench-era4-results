import { createContainer } from '../container'
import {
  AwilixInitializationError,
  AwilixNotInitializedError,
  AwilixResolutionError,
} from '../errors'
import { InjectionMode } from '../injection-mode'
import { asClass, asFunction, asValue } from '../resolvers'

// ─────────────────────────────────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────────────────────────────────

class DatabasePool {
  connected = false
  async connect() {
    this.connected = true
  }
  async disconnect() {
    this.connected = false
  }
}

class CacheService {
  warmedUp = false
  constructor(public database: DatabasePool) {}
  warm() {
    this.warmedUp = true
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// Basic initialization
// ─────────────────────────────────────────────────────────────────────────────

describe('container.initialize()', () => {
  it('returns totalDuration and metrics on success', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      database: asClass(DatabasePool)
        .singleton()
        .initializer(async (inst) => {
          await inst.connect()
          return inst
        }),
    })

    const result = await container.initialize()

    expect(result.totalDuration).toBeGreaterThanOrEqual(0)
    expect(result.metrics.database.level).toBe(0)
    expect(result.metrics.database.duration).toBeGreaterThanOrEqual(0)
    expect(container.resolve<DatabasePool>('database').connected).toBe(true)
  })

  it('respects level ordering (dependency must be initialized before dependent)', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const initOrder: string[] = []

    container.register({
      database: asClass(DatabasePool)
        .singleton()
        .initializer(async (inst) => {
          initOrder.push('database')
          return inst
        }),
      cache: asClass(CacheService)
        .singleton()
        .initializer(async (inst) => {
          initOrder.push('cache')
          return inst
        }),
    })

    const result = await container.initialize()

    expect(initOrder[0]).toBe('database')
    expect(initOrder[1]).toBe('cache')
    expect(result.metrics.database.level).toBe(0)
    expect(result.metrics.cache.level).toBe(1)
  })

  it('initializes services at the same level in parallel', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const starts: number[] = []

    class SvcA {}
    class SvcB {}

    container.register({
      svcA: asClass(SvcA)
        .singleton()
        .initializer(async () => {
          starts.push(Date.now())
          await new Promise((r) => setTimeout(r, 30))
        }),
      svcB: asClass(SvcB)
        .singleton()
        .initializer(async () => {
          starts.push(Date.now())
          await new Promise((r) => setTimeout(r, 30))
        }),
    })

    await container.initialize()

    // Both started at roughly the same time (within 20ms)
    const diff = Math.abs(starts[1] - starts[0])
    expect(diff).toBeLessThan(20)
  })

  it('concurrency option limits parallel initializations within a level', async () => {
    const container = createContainer()
    let concurrentRunning = 0
    let maxConcurrent = 0

    const makeSvc = () =>
      asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          concurrentRunning++
          maxConcurrent = Math.max(maxConcurrent, concurrentRunning)
          await new Promise((r) => setTimeout(r, 20))
          concurrentRunning--
        })

    container.register({
      s1: makeSvc(),
      s2: makeSvc(),
      s3: makeSvc(),
      s4: makeSvc(),
    })

    await container.initialize({ concurrency: 2 })
    expect(maxConcurrent).toBeLessThanOrEqual(2)
  })

  // ── Idempotency ───────────────────────────────────────────────────────────

  it('is idempotent: calling again after success returns immediately', async () => {
    const container = createContainer()
    let callCount = 0

    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          callCount++
        }),
    })

    const r1 = await container.initialize()
    const r2 = await container.initialize()
    const r3 = await container.initialize()

    expect(callCount).toBe(1)
    expect(r2).toBe(r1) // returns the same cached result
    expect(r3).toBe(r1)
  })

  // ── Services without initializers ─────────────────────────────────────────

  it('services without initializers can be resolved before initialize()', () => {
    const container = createContainer()
    container.register({ config: asValue({ host: 'localhost' }) })

    expect(() => container.resolve('config')).not.toThrow()
  })

  it('initializer-bearing services throw AwilixNotInitializedError before initialize()', () => {
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {}),
    })

    expect(() => container.resolve('svc')).toThrow(AwilixNotInitializedError)
    expect(() => container.resolve('svc')).toThrow(/not initialized/i)
  })

  // ── Initializer return value replaces the cached instance ─────────────────

  it('returned value from initializer replaces the cached instance', async () => {
    const container = createContainer()

    container.register({
      svc: asFunction(() => ({ v: 1 }))
        .singleton()
        .initializer(async (_inst) => ({ v: 2 })),
    })

    await container.initialize()
    expect((container.resolve('svc') as any).v).toBe(2)
  })

  // ── works with asFunction ─────────────────────────────────────────────────

  it('works with asFunction() resolvers', async () => {
    const container = createContainer()
    let initialized = false

    container.register({
      svc: asFunction(() => ({ val: 1 }))
        .singleton()
        .initializer(async (inst) => {
          initialized = true
          return inst
        }),
    })

    await container.initialize()
    expect(initialized).toBe(true)
  })

  // ── Failure & rollback ───────────────────────────────────────────────────

  it('throws AwilixInitializationError with cause on failure', async () => {
    const container = createContainer()
    const cause = new Error('connection refused')

    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          throw cause
        }),
    })

    const err = await container.initialize().catch((e) => e)
    expect(err).toBeInstanceOf(AwilixInitializationError)
    expect(err.message).toContain('svc')
    expect(err.cause).toBe(cause)
  })

  it('rollback calls disposers in reverse initialization order', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const disposedOrder: string[] = []

    container.register({
      svcA: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {})
        .disposer(() => {
          disposedOrder.push('svcA')
        }),
      svcB: asFunction((svcA: object) => ({}))
        .singleton()
        .initializer(async () => {
          throw new Error('svcB failed')
        })
        .disposer(() => {
          disposedOrder.push('svcB')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    // svcA was initialized before svcB, so it should be disposed first (reverse order)
    expect(disposedOrder).toEqual(['svcA'])
  })

  it('allows in-flight initializers at same level to complete before rollback', async () => {
    const container = createContainer()
    const completed: string[] = []

    let resolveB!: () => void
    const bStarted = new Promise<void>((r) => {
      resolveB = r
    })

    container.register({
      svcA: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          resolveB() // signal that A has started
          await new Promise((r) => setTimeout(r, 50)) // A takes longer
          completed.push('svcA')
        }),
      svcB: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          await bStarted
          completed.push('svcB')
          throw new Error('svcB failed')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    // both should have completed (or at least svcA which takes longer)
    expect(completed).toContain('svcA')
    expect(completed).toContain('svcB')
  })

  it('disposer errors during rollback do not override the original error', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })

    container.register({
      svcA: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {})
        .disposer(async () => {
          throw new Error('disposer error')
        }),
      svcB: asFunction((svcA: object) => ({}))
        .singleton()
        .initializer(async () => {
          throw new Error('original initialization error')
        }),
    })

    const err = await container.initialize().catch((e) => e)
    expect(err).toBeInstanceOf(AwilixInitializationError)
    expect(err.cause.message).toBe('original initialization error')
  })

  // ── Re-initialization after failure ──────────────────────────────────────

  it('throws on re-initialization after failure', async () => {
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          throw new Error('failed')
        }),
    })

    await container.initialize().catch(() => {})
    await expect(container.initialize()).rejects.toThrow(
      /previously failed|Cannot re-initialize/i,
    )
  })

  // ── Circular dependency detection ────────────────────────────────────────

  it('detects circular deps during graph construction without setting failed state', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })

    // Register two services that depend on each other
    container.register({
      svcA: asFunction((svcB: object) => ({}))
        .singleton()
        .initializer(async () => {}),
      svcB: asFunction((svcA: object) => ({}))
        .singleton()
        .initializer(async () => {}),
    })

    // Should throw AwilixResolutionError (not AwilixInitializationError)
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)

    // Container should still be idle (retry allowed)
    // Fix the registrations and retry:
    container.register({
      svcA: asFunction(() => ({})).singleton().initializer(async () => {}),
      svcB: asFunction(() => ({})).singleton().initializer(async () => {}),
    })
    // Should succeed now
    await expect(container.initialize()).resolves.toBeDefined()
  })

  // ── Scoped container initialization ─────────────────────────────────────

  it('scoped containers initialize independently without re-initializing parent singletons', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    let dbInitCount = 0

    class DB {}
    class UserRepo {
      constructor(public db: DB) {}
    }

    container.register({
      db: asClass(DB)
        .singleton()
        .initializer(async () => {
          dbInitCount++
        }),
    })

    await container.initialize()
    expect(dbInitCount).toBe(1)

    const scope = container.createScope()
    scope.register({
      userRepo: asClass(UserRepo)
        .scoped()
        .initializer(async (inst) => inst),
    })

    await scope.initialize()
    expect(dbInitCount).toBe(1) // NOT re-initialized
    expect(scope.resolve<UserRepo>('userRepo').db).toBeInstanceOf(DB)
  })
})
