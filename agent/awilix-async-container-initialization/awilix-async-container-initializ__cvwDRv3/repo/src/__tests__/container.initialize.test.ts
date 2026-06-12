/**
 * Comprehensive test for container.initialize() feature
 */

import { createContainer } from '../container'
import {
  asClass,
  asFunction,
  asValue,
} from '../resolvers'
import {
  AwilixNotInitializedError,
  AwilixInitializationError,
  AwilixResolutionError,
} from '../errors'

// ---- helpers ----

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

class DatabasePool {
  connected = false
  disposed = false

  async connect() {
    this.connected = true
  }
}


// ---- tests ----

describe('container.initialize()', () => {
  test('basic initialization of a singleton', async () => {
    const container = createContainer()
    container.register({
      db: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          await instance.connect()
          return instance
        }),
    })

    const result = await container.initialize()

    expect(result.totalDuration).toBeGreaterThanOrEqual(0)
    expect(result.metrics.db).toBeDefined()
    expect(result.metrics.db.level).toBe(0)
    expect(result.metrics.db.duration).toBeGreaterThanOrEqual(0)

    const db = container.resolve<DatabasePool>('db')
    expect(db.connected).toBe(true)
  })

  test('resolving service before initialize throws AwilixNotInitializedError', () => {
    const container = createContainer()
    container.register({
      db: asClass(DatabasePool).singleton().initializer(async (instance) => {
        await instance.connect()
      }),
    })

    expect(() => container.resolve('db')).toThrow(AwilixNotInitializedError)
    expect(() => container.resolve('db')).toThrow(/not initialized/)
  })

  test('services without initializers can be resolved before initialize()', () => {
    const container = createContainer()
    container.register({
      db: asClass(DatabasePool).singleton().initializer(async (instance) => {
        await instance.connect()
      }),
      config: asValue({ host: 'localhost' }),
    })

    // config has no initializer, should be resolvable
    expect(container.resolve('config')).toEqual({ host: 'localhost' })
  })

  test('idempotent: calling initialize() multiple times returns same result', async () => {
    const container = createContainer()
    let initCount = 0
    container.register({
      svc: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          initCount++
          await instance.connect()
        }),
    })

    const result1 = await container.initialize()
    const result2 = await container.initialize()
    const result3 = await container.initialize()

    expect(initCount).toBe(1)
    expect(result1).toBe(result2) // Same object reference
    expect(result2).toBe(result3)
  })

  test('level ordering: dependency is initialized before dependent', async () => {
    const initOrder: string[] = []

    const container = createContainer()
    container.register({
      db: asClass(DatabasePool)
        .singleton()
        .classic()
        .initializer(async (instance) => {
          initOrder.push('db')
          await instance.connect()
        }),
      app: asFunction(
        function app(db: DatabasePool) {
          return { db }
        },
      )
        .singleton()
        .classic()
        .initializer(async (instance: { db: DatabasePool }) => {
          initOrder.push('app')
          expect(instance.db.connected).toBe(true)
        }),
    })

    const result = await container.initialize()

    expect(initOrder).toEqual(['db', 'app'])
    expect(result.metrics.db.level).toBe(0)
    expect(result.metrics.app.level).toBe(1)
  })

  test('parallel initialization within a level', async () => {
    const startTimes: Record<string, number> = {}
    const container = createContainer()

    container.register({
      svc1: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          startTimes.svc1 = Date.now()
          await delay(50)
          await instance.connect()
        }),
      svc2: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          startTimes.svc2 = Date.now()
          await delay(50)
          await instance.connect()
        }),
    })

    const start = Date.now()
    await container.initialize()
    const elapsed = Date.now() - start

    // Should run in parallel, taking ~50ms not ~100ms
    expect(elapsed).toBeLessThan(90)
    // Both started roughly at same time
    expect(Math.abs(startTimes.svc1 - startTimes.svc2)).toBeLessThan(30)
  })

  test('concurrency option limits parallel initializers', async () => {
    const activeNow: string[] = []
    let maxConcurrent = 0

    const container = createContainer()
    for (let i = 1; i <= 4; i++) {
      const name = `svc${i}`
      container.register({
        [name]: asClass(DatabasePool)
          .singleton()
          .initializer(async () => {
            activeNow.push(name)
            if (activeNow.length > maxConcurrent) maxConcurrent = activeNow.length
            await delay(30)
            activeNow.splice(activeNow.indexOf(name), 1)
          }),
      })
    }

    await container.initialize({ concurrency: 2 })

    expect(maxConcurrent).toBeLessThanOrEqual(2)
  })

  test('initialization failure triggers rollback in reverse order (sequential chain)', async () => {
    // Use a sequential chain to get deterministic order:
    // chain1 (level 0) → chain2 (level 1) → chain3 (level 2, fails)
    const initOrder: string[] = []
    const disposeOrder: string[] = []

    const container = createContainer()
    container.register({
      chain1: asFunction(function chain1() {
        return { id: 1 }
      })
        .singleton()
        .classic()
        .disposer(() => { disposeOrder.push('chain1') })
        .initializer(async (instance) => {
          initOrder.push('chain1')
          return instance
        }),

      chain2: asFunction(function chain2(chain1: unknown) {
        return { id: 2, chain1 }
      })
        .singleton()
        .classic()
        .disposer(() => { disposeOrder.push('chain2') })
        .initializer(async (instance) => {
          initOrder.push('chain2')
          return instance
        }),

      chain3: asFunction(function chain3(chain2: unknown) {
        return { id: 3, chain2 }
      })
        .singleton()
        .classic()
        .initializer(async () => {
          initOrder.push('chain3')
          throw new Error('chain3 init failed')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)

    // chain1 and chain2 were successfully initialized (chain3 threw before being added)
    expect(initOrder).toEqual(['chain1', 'chain2', 'chain3'])
    // Dispose in reverse order: chain2 first, then chain1
    expect(disposeOrder).toEqual(['chain2', 'chain1'])
  })

  test('AwilixInitializationError has cause property', async () => {
    const originalError = new Error('original error')
    const container = createContainer()
    container.register({
      svc: asClass(DatabasePool)
        .singleton()
        .initializer(async () => {
          throw originalError
        }),
    })

    let caught: unknown
    try {
      await container.initialize()
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(AwilixInitializationError)
    expect((caught as AwilixInitializationError).message).toContain('svc')
    expect((caught as AwilixInitializationError).message).toContain('original error')
    expect((caught as AwilixInitializationError).cause).toBe(originalError)
  })

  test('disposer errors during rollback do not override original error', async () => {
    const container = createContainer()
    container.register({
      svc1: asClass(DatabasePool)
        .singleton()
        .disposer(() => {
          throw new Error('disposer error')
        })
        .initializer(async (instance) => {
          await instance.connect()
        }),
      svc2: asFunction(function svc2(svc1: DatabasePool) {
        return { svc1 }
      })
        .singleton()
        .classic()
        .initializer(async () => {
          throw new Error('init error')
        }),
    })

    let caught: unknown
    try {
      await container.initialize()
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(AwilixInitializationError)
    expect((caught as AwilixInitializationError).message).toContain('init error')
  })

  test('re-initialization after failure throws with matching message', async () => {
    const container = createContainer()
    container.register({
      svc: asClass(DatabasePool)
        .singleton()
        .initializer(async () => {
          throw new Error('fail')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    await expect(container.initialize()).rejects.toThrow(
      /previously failed|Cannot re-initialize/,
    )
  })

  test('circular dependency in graph throws AwilixResolutionError (container stays in idle state)', async () => {
    const container = createContainer()
    // Create circular deps: svcA→svcB→svcA
    container.register({
      svcA: asFunction(function svcA(svcB: unknown) {
        return { svcB }
      })
        .singleton()
        .classic()
        .initializer(async (instance) => {
          return instance
        }),
      svcB: asFunction(function svcB(svcA: unknown) {
        return { svcA }
      })
        .singleton()
        .classic()
        .initializer(async (instance) => {
          return instance
        }),
    })

    // Graph construction should detect the cycle and throw AwilixResolutionError
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)

    // Container should NOT be in 'failed' state - should be retryable
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)
    // Specifically, should NOT throw "previously failed"
    try {
      await container.initialize()
    } catch (err) {
      expect((err as Error).message).not.toMatch(/previously failed|Cannot re-initialize/)
    }
  })

  test('initializer can return a replacement instance', async () => {
    const replacement = new DatabasePool()
    replacement.connected = true

    const container = createContainer()
    container.register({
      db: asClass(DatabasePool)
        .singleton()
        .initializer(async () => {
          return replacement
        }),
    })

    await container.initialize()

    const db = container.resolve<DatabasePool>('db')
    expect(db).toBe(replacement)
    expect(db.connected).toBe(true)
  })

  test('asFunction resolver works with initializer', async () => {
    const container = createContainer()
    container.register({
      config: asValue({ host: 'localhost' }),
      connection: asFunction(function connection(config: unknown) {
        return { status: 'pending', config }
      })
        .singleton()
        .classic()
        .initializer(async (instance: { status: string }) => {
          instance.status = 'connected'
        }),
    })

    await container.initialize()

    const conn = container.resolve<{ status: string }>('connection')
    expect(conn.status).toBe('connected')
  })

  test('scoped container can be initialized independently', async () => {
    const container = createContainer()
    container.register({
      db: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          await instance.connect()
        }),
    })

    // Initialize parent first
    await container.initialize()

    // Create scoped container with its own service
    const scope = container.createScope()
    let scopeInitCalled = false
    scope.register({
      scopedService: asFunction(function scopedService(db: DatabasePool) {
        return { db }
      })
        .scoped()
        .classic()
        .initializer(async (instance) => {
          scopeInitCalled = true
          return instance
        }),
    })

    const scopeResult = await scope.initialize()
    expect(scopeInitCalled).toBe(true)
    expect(scopeResult.metrics.scopedService).toBeDefined()
    // db was already initialized in parent, not re-initialized in scope
    expect(scopeResult.metrics.db).toBeUndefined()
  })

  test('no initializers - initialize() returns immediately with empty metrics', async () => {
    const container = createContainer()
    container.register({
      config: asValue({ host: 'localhost' }),
      db: asClass(DatabasePool).singleton(), // no initializer
    })

    const result = await container.initialize()
    expect(result.metrics).toEqual({})
    expect(result.totalDuration).toBeGreaterThanOrEqual(0)
  })

  test('in-flight initializers complete before rollback when one fails', async () => {
    const completed: string[] = []
    const container = createContainer()

    container.register({
      svc1: asClass(DatabasePool)
        .singleton()
        .initializer(async () => {
          await delay(50)
          completed.push('svc1')
        }),
      svc2: asClass(DatabasePool)
        .singleton()
        .initializer(async () => {
          // Fails quickly
          throw new Error('svc2 failed')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)

    // svc1 was in-flight when svc2 failed, it should have completed
    expect(completed).toContain('svc1')
  })
})
