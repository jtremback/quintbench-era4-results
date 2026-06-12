import { createContainer } from '../container'
import {
  AwilixInitializationError,
  AwilixNotInitializedError,
} from '../errors'
import { AwilixResolutionError } from '../errors'
import { asClass, asFunction, asValue } from '../resolvers'

describe('container.initialize()', () => {
  // ─── Basic initialization ────────────────────────────────────────────────────

  it('returns InitializeResult with totalDuration and per-service metrics', async () => {
    const container = createContainer()
    class Svc {}
    container.register({
      svc: asClass(Svc)
        .singleton()
        .initializer(async (inst: Svc) => inst),
    })
    const result = await container.initialize()
    expect(typeof result.totalDuration).toBe('number')
    expect(result.totalDuration).toBeGreaterThanOrEqual(0)
    expect(typeof result.metrics.svc.duration).toBe('number')
    expect(result.metrics.svc.level).toBe(0)
  })

  it('resolves singleton instances and caches them', async () => {
    const container = createContainer()
    class DB {
      connected = false
      async connect() {
        this.connected = true
      }
    }
    container.register({
      database: asClass(DB)
        .singleton()
        .initializer(async (inst: DB) => {
          await inst.connect()
          return inst
        }),
    })
    await container.initialize()
    const db = container.resolve<DB>('database')
    expect(db.connected).toBe(true)
  })

  it('works with asFunction() resolvers', async () => {
    const container = createContainer()
    let initCalled = false
    container.register({
      myService: asFunction(() => ({ value: 1 }))
        .singleton()
        .initializer(async (inst: any) => {
          initCalled = true
          return { ...inst, initialized: true }
        }),
    })
    await container.initialize()
    expect(initCalled).toBe(true)
    const svc = container.resolve<any>('myService')
    expect(svc.initialized).toBe(true)
    expect(svc.value).toBe(1)
  })

  it('passes instance to initializer and uses returned replacement', async () => {
    const container = createContainer()
    const original = { name: 'original' }
    const replacement = { name: 'replacement' }
    container.register({
      item: asFunction(() => original)
        .singleton()
        .initializer(async (_inst: any) => replacement),
    })
    await container.initialize()
    const resolved = container.resolve<any>('item')
    expect(resolved).toBe(replacement)
  })

  // ─── Level ordering ──────────────────────────────────────────────────────────

  it('assigns level 0 to services with no initializer-dependencies', async () => {
    const container = createContainer()
    class A {}
    class B {}
    container.register({
      a: asClass(A).singleton().initializer(async (i: A) => i),
      b: asClass(B).singleton().initializer(async (i: B) => i),
    })
    const result = await container.initialize()
    expect(result.metrics.a.level).toBe(0)
    expect(result.metrics.b.level).toBe(0)
  })

  it('assigns level 1 to services that depend on level-0 initializers', async () => {
    const container = createContainer()
    const order: string[] = []
    class A {}
    class B {}
    class C {
      constructor(public a: A, public b: B) {}
    }
    container.register({
      a: asClass(A)
        .singleton()
        .initializer(async (i: A) => {
          order.push('A')
          return i
        }),
      b: asClass(B)
        .singleton()
        .initializer(async (i: B) => {
          order.push('B')
          return i
        }),
      c: asClass(C)
        .singleton()
        .initializer(async (i: C) => {
          order.push('C')
          return i
        }),
    })
    const result = await container.initialize()
    expect(result.metrics.a.level).toBe(0)
    expect(result.metrics.b.level).toBe(0)
    expect(result.metrics.c.level).toBe(1)
    expect(order.indexOf('C')).toBeGreaterThan(order.indexOf('A'))
    expect(order.indexOf('C')).toBeGreaterThan(order.indexOf('B'))
  })

  it('respects multi-level dependency chains', async () => {
    const container = createContainer()
    const order: string[] = []
    class A {}
    class B {
      constructor(public a: A) {}
    }
    class C {
      constructor(public b: B) {}
    }
    container.register({
      a: asClass(A)
        .singleton()
        .initializer(async (i: A) => {
          order.push('A')
          return i
        }),
      b: asClass(B)
        .singleton()
        .initializer(async (i: B) => {
          order.push('B')
          return i
        }),
      c: asClass(C)
        .singleton()
        .initializer(async (i: C) => {
          order.push('C')
          return i
        }),
    })
    const result = await container.initialize()
    expect(result.metrics.a.level).toBe(0)
    expect(result.metrics.b.level).toBe(1)
    expect(result.metrics.c.level).toBe(2)
    expect(order).toEqual(['A', 'B', 'C'])
  })

  it('concurrency option limits parallel initializers within a level', async () => {
    const container = createContainer()
    let maxConcurrent = 0
    let currentConcurrent = 0

    async function makeInitializer() {
      currentConcurrent++
      if (currentConcurrent > maxConcurrent) maxConcurrent = currentConcurrent
      await new Promise((r) => setTimeout(r, 10))
      currentConcurrent--
    }

    container.register({
      a: asFunction(() => ({}))
        .singleton()
        .initializer(async (i: any) => { await makeInitializer(); return i }),
      b: asFunction(() => ({}))
        .singleton()
        .initializer(async (i: any) => { await makeInitializer(); return i }),
      c: asFunction(() => ({}))
        .singleton()
        .initializer(async (i: any) => { await makeInitializer(); return i }),
    })

    await container.initialize({ concurrency: 2 })
    expect(maxConcurrent).toBeLessThanOrEqual(2)
  })

  // ─── AwilixNotInitializedError ───────────────────────────────────────────────

  it('throws AwilixNotInitializedError when resolving before initialize()', () => {
    const container = createContainer()
    class Svc {}
    container.register({
      svc: asClass(Svc).singleton().initializer(async (i: Svc) => i),
    })
    expect(() => container.resolve('svc')).toThrow(AwilixNotInitializedError)
    expect(() => container.resolve('svc')).toThrow(/not initialized/i)
  })

  it('allows resolving services without initializers before initialize()', () => {
    const container = createContainer()
    container.register({
      value: asValue(42),
      helper: asFunction(() => 'helper').singleton(),
    })
    expect(container.resolve<number>('value')).toBe(42)
    expect(container.resolve<string>('helper')).toBe('helper')
  })

  // ─── Failure and rollback ────────────────────────────────────────────────────

  it('throws AwilixInitializationError with registration name and original error', async () => {
    const container = createContainer()
    class Svc {}
    const originalError = new Error('connection refused')
    container.register({
      svc: asClass(Svc).singleton().initializer(async () => {
        throw originalError
      }),
    })
    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    await expect(container.initialize().catch((e) => e.message)).resolves.toMatch(/svc/)
    try {
      await container.initialize()
    } catch (e) {
      // second call should throw "previously failed"
    }
  })

  it('wraps init error cause correctly', async () => {
    const container = createContainer()
    class Svc {}
    const cause = new Error('inner error')
    container.register({
      svc: asClass(Svc).singleton().initializer(async () => {
        throw cause
      }),
    })
    try {
      await container.initialize()
      fail('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(AwilixInitializationError)
      expect((err as AwilixInitializationError).cause).toBe(cause)
      expect((err as AwilixInitializationError).message).toContain('inner error')
      expect((err as AwilixInitializationError).message).toContain('svc')
    }
  })

  it('disposes already-initialized services in reverse order on failure', async () => {
    const container = createContainer()
    const disposed: string[] = []
    class A {}
    class B { constructor(public a: A) {} }
    class C { constructor(public b: B) {} }

    container.register({
      a: asClass(A)
        .singleton()
        .initializer(async (i: A) => i)
        .disposer(async () => { disposed.push('A') }),
      b: asClass(B)
        .singleton()
        .initializer(async (i: B) => i)
        .disposer(async () => { disposed.push('B') }),
      c: asClass(C)
        .singleton()
        .initializer(async () => {
          throw new Error('C failed')
        })
        .disposer(async () => { disposed.push('C') }),
    })

    await expect(container.initialize()).rejects.toThrow()
    // A and B were initialized, C failed — rollback: B then A
    expect(disposed).toEqual(['B', 'A'])
  })

  it('allows in-flight initializers at same level to complete before rollback', async () => {
    const container = createContainer()
    const events: string[] = []

    container.register({
      // Both a and b are at level 0 and run in parallel
      a: asFunction(() => ({}))
        .singleton()
        .initializer(async (i: any) => {
          await new Promise((r) => setTimeout(r, 50))
          events.push('A-done')
          return i
        })
        .disposer(async () => { events.push('A-disposed') }),
      b: asFunction(() => ({}))
        .singleton()
        .initializer(async (_i: any) => {
          events.push('B-failed')
          throw new Error('B failed immediately')
        }),
    })

    await expect(container.initialize()).rejects.toThrow()
    // A should have completed before rollback happened
    expect(events.indexOf('A-done')).toBeLessThan(events.indexOf('A-disposed'))
  })

  it('does not propagate disposer errors during rollback', async () => {
    const container = createContainer()
    class A {}
    class B {}

    container.register({
      a: asClass(A)
        .singleton()
        .initializer(async (i: A) => i)
        .disposer(async () => {
          throw new Error('disposer error — should NOT override init error')
        }),
      b: asClass(B)
        .singleton()
        .initializer(async () => {
          throw new Error('real init error')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    await expect(container.initialize().catch((e) => e.message)).resolves.toContain('real init error')
  })

  // ─── Idempotency ────────────────────────────────────────────────────────────

  it('is idempotent: second call returns the same result', async () => {
    let count = 0
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async (i: any) => {
          count++
          return i
        }),
    })
    const r1 = await container.initialize()
    const r2 = await container.initialize()
    expect(r1).toBe(r2)
    expect(count).toBe(1)
  })

  // ─── Re-initialization after failure ────────────────────────────────────────

  it('throws on re-initialization after failure', async () => {
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          throw new Error('fail')
        }),
    })
    await expect(container.initialize()).rejects.toThrow()
    await expect(container.initialize()).rejects.toThrow(
      /previously failed|Cannot re-initialize/i,
    )
  })

  // ─── Circular dependency detection ──────────────────────────────────────────

  it('detects circular dependencies during graph construction and throws AwilixResolutionError', async () => {
    const container = createContainer()
    container.register({
      foo: asFunction(({ bar }: any) => ({ bar }))
        .singleton()
        .initializer(async (i: any) => i),
      bar: asFunction(({ foo }: any) => ({ foo }))
        .singleton()
        .initializer(async (i: any) => i),
    })
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)
  })

  it('does not transition container to failed state on circular dep detection', async () => {
    const container = createContainer()
    container.register({
      foo: asFunction(({ bar }: any) => ({ bar }))
        .singleton()
        .initializer(async (i: any) => i),
      bar: asFunction(({ foo }: any) => ({ foo }))
        .singleton()
        .initializer(async (i: any) => i),
    })
    // First call throws AwilixResolutionError
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)
    // Second call also throws AwilixResolutionError (NOT "previously failed")
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)
    // Confirm it's NOT the "previously failed" error
    const err = await container.initialize().catch((e) => e)
    expect(err.message).not.toMatch(/previously failed|Cannot re-initialize/i)
  })

  // ─── Scoped containers ───────────────────────────────────────────────────────

  it('scoped container can be initialized independently', async () => {
    const rootContainer = createContainer()
    let rootInitCount = 0

    class RootSvc {}
    class ScopedSvc {}

    rootContainer.register({
      rootSvc: asClass(RootSvc)
        .singleton()
        .initializer(async (i: RootSvc) => {
          rootInitCount++
          return i
        }),
    })

    await rootContainer.initialize()
    expect(rootInitCount).toBe(1)

    const scope = rootContainer.createScope()
    scope.register({
      scopedSvc: asClass(ScopedSvc)
        .scoped()
        .initializer(async (i: ScopedSvc) => i),
    })

    await scope.initialize()
    // Root singleton should NOT be re-initialized
    expect(rootInitCount).toBe(1)
    // Scoped service should be resolved
    const svc = scope.resolve<ScopedSvc>('scopedSvc')
    expect(svc).toBeInstanceOf(ScopedSvc)
  })
})
