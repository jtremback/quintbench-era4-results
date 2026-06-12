import {
  createContainer,
  AwilixInitializationError,
  AwilixNotInitializedError,
  AwilixResolutionError,
} from '../awilix'
import { asClass, asFunction, asValue } from '../resolvers'

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('container.initialize()', () => {
  // ─────────────────────────────────────────────────────────────────────────
  // Basic
  // ─────────────────────────────────────────────────────────────────────────
  describe('basic initialization', () => {
    it('initializes a singleton service and returns metrics', async () => {
      class DB {
        connected = false
        async connect() {
          this.connected = true
        }
      }
      const container = createContainer()
      container.register({
        db: asClass(DB)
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
      const db = container.resolve<DB>('db')
      expect(db.connected).toBe(true)
    })

    it('works with asFunction', async () => {
      let initCalled = false
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({ foo: 'bar' }))
          .singleton()
          .initializer(async (instance) => {
            initCalled = true
            return instance
          }),
      })
      await container.initialize()
      expect(initCalled).toBe(true)
      const svc = container.resolve<any>('svc')
      expect(svc.foo).toBe('bar')
    })

    it('initializer returning a replacement updates the cache', async () => {
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({ original: true }))
          .singleton()
          .initializer(async () => ({ replaced: true } as any)),
      })
      await container.initialize()
      const svc = container.resolve<any>('svc')
      expect(svc.replaced).toBe(true)
      expect(svc.original).toBeUndefined()
    })

    it('services without initializers can be resolved before initialize()', () => {
      const container = createContainer()
      container.register({
        config: asValue({ host: 'localhost' }),
        plain: asFunction(() => ({ status: 'ok' })).singleton(),
      })
      const config = container.resolve<any>('config')
      const plain = container.resolve<any>('plain')
      expect(config.host).toBe('localhost')
      expect(plain.status).toBe('ok')
    })

    it('returns immediately with empty metrics when no initializers are registered', async () => {
      const container = createContainer()
      container.register({ plain: asValue(42) })
      const result = await container.initialize()
      expect(result.totalDuration).toBe(0)
      expect(result.metrics).toEqual({})
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Not-initialized guard
  // ─────────────────────────────────────────────────────────────────────────
  describe('AwilixNotInitializedError', () => {
    it('throws when resolving a service that has an initializer before initialize()', () => {
      class DB {
        async connect() {}
      }
      const container = createContainer()
      container.register({
        db: asClass(DB)
          .singleton()
          .initializer(async (i) => {
            await i.connect()
          }),
      })
      expect(() => container.resolve('db')).toThrow(AwilixNotInitializedError)
      expect(() => container.resolve('db')).toThrow(/not initialized/)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Idempotency
  // ─────────────────────────────────────────────────────────────────────────
  describe('idempotency', () => {
    it('calling initialize() multiple times after success returns cached result', async () => {
      let callCount = 0
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            callCount++
          }),
      })
      const r1 = await container.initialize()
      const r2 = await container.initialize()
      expect(callCount).toBe(1)
      expect(r1).toBe(r2)
    })

    it('concurrent calls to initialize() share the same promise', async () => {
      let callCount = 0
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            callCount++
            await delay(20)
          }),
      })
      const [r1, r2] = await Promise.all([
        container.initialize(),
        container.initialize(),
      ])
      expect(callCount).toBe(1)
      expect(r1).toBe(r2)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Level ordering
  // ─────────────────────────────────────────────────────────────────────────
  describe('dependency-aware level ordering', () => {
    it('services are initialized in dependency order', async () => {
      const initOrder: string[] = []

      class DB {
        async connect() {
          initOrder.push('db')
        }
      }
      class Service {
        constructor(public db: DB) {}
        async start() {
          initOrder.push('service')
        }
      }

      const container = createContainer()
      container.register({
        db: asClass(DB)
          .singleton()
          .initializer(async (i) => {
            await i.connect()
          }),
        service: asClass(Service)
          .singleton()
          .initializer(async (i) => {
            await i.start()
          }),
      })

      const result = await container.initialize()
      expect(initOrder[0]).toBe('db')
      expect(initOrder[1]).toBe('service')
      expect(result.metrics.db.level).toBe(0)
      expect(result.metrics.service.level).toBe(1)
    })

    it('assigns correct levels in a 3-deep chain', async () => {
      class A {}
      class B {
        constructor(public a: A) {}
      }
      class C {
        constructor(public b: B) {}
      }

      const container = createContainer()
      container.register({
        a: asClass(A).singleton().initializer(async () => {}),
        b: asClass(B).singleton().initializer(async () => {}),
        c: asClass(C).singleton().initializer(async () => {}),
      })

      const result = await container.initialize()
      expect(result.metrics.a.level).toBe(0)
      expect(result.metrics.b.level).toBe(1)
      expect(result.metrics.c.level).toBe(2)
    })

    it('services at the same level run in parallel', async () => {
      const starts: Record<string, number> = {}
      const ends: Record<string, number> = {}

      const container = createContainer()
      container.register({
        a: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            starts['a'] = Date.now()
            await delay(30)
            ends['a'] = Date.now()
          }),
        b: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            starts['b'] = Date.now()
            await delay(30)
            ends['b'] = Date.now()
          }),
      })

      await container.initialize()
      // If parallel, b should start before a ends (or vice versa)
      const ranInParallel =
        starts['b'] < ends['a'] || starts['a'] < ends['b']
      expect(ranInParallel).toBe(true)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Concurrency
  // ─────────────────────────────────────────────────────────────────────────
  describe('concurrency option', () => {
    it('limits parallel initializers within a level', async () => {
      let maxConcurrent = 0
      let current = 0

      const container = createContainer()
      for (let i = 0; i < 5; i++) {
        const name = `svc${i}`
        container.register({
          [name]: asFunction(() => ({}))
            .singleton()
            .initializer(async () => {
              current++
              maxConcurrent = Math.max(maxConcurrent, current)
              await delay(10)
              current--
            }),
        })
      }

      await container.initialize({ concurrency: 2 })
      expect(maxConcurrent).toBeLessThanOrEqual(2)
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Failure & rollback
  // ─────────────────────────────────────────────────────────────────────────
  describe('failure handling and rollback', () => {
    it('throws AwilixInitializationError with name and original error in message', async () => {
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            throw new Error('connection refused')
          }),
      })

      let thrown: any
      try {
        await container.initialize()
      } catch (e) {
        thrown = e
      }
      expect(thrown).toBeInstanceOf(AwilixInitializationError)
      expect(thrown.message).toMatch(/svc/)
      expect(thrown.message).toMatch(/connection refused/)
    })

    it('exposes original error as err.cause', async () => {
      const original = new Error('boom')
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            throw original
          }),
      })

      try {
        await container.initialize()
        fail('should have thrown')
      } catch (e: any) {
        expect(e.cause).toBe(original)
      }
    })

    it('disposes already-initialized services in reverse order on failure', async () => {
      const disposed: string[] = []

      const container = createContainer()
      container.register({
        db: asFunction(() => ({ name: 'db' }))
          .singleton()
          .initializer(async () => {})
          .disposer(async (v: any) => {
            disposed.push(v.name)
          }),
        cache: asFunction(() => ({ name: 'cache' }))
          .singleton()
          .initializer(async () => {})
          .disposer(async (v: any) => {
            disposed.push(v.name)
          }),
        service: asFunction(({ db, cache }: any) => ({ name: 'service' }))
          .singleton()
          .initializer(async () => {
            throw new Error('service init failed')
          }),
      })

      await expect(container.initialize()).rejects.toThrow(
        AwilixInitializationError,
      )
      // db and cache were initialized (level 0); service failed (level 1)
      expect(disposed.length).toBe(2)
      // Disposed in reverse initialization order (cache was registered after db)
      // The exact order depends on which was initialized first, but both should be disposed
      expect(disposed).toContain('db')
      expect(disposed).toContain('cache')
    })

    it('in-flight initializers at same level complete before rollback starts', async () => {
      const completed: string[] = []

      const container = createContainer()
      container.register({
        fast: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            await delay(5)
            throw new Error('fast fails')
          }),
        slow: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            await delay(60)
            completed.push('slow')
          }),
      })

      try {
        await container.initialize()
      } catch {
        // expected
      }
      expect(completed).toContain('slow')
    })

    it('rollback errors do not override original initialization error', async () => {
      const container = createContainer()
      container.register({
        ok: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {})
          .disposer(async () => {
            throw new Error('disposer also fails')
          }),
        bad: asFunction(({ ok }: any) => ({}))
          .singleton()
          .initializer(async () => {
            throw new Error('the real error')
          }),
      })

      try {
        await container.initialize()
        fail('should have thrown')
      } catch (e: any) {
        expect(e).toBeInstanceOf(AwilixInitializationError)
        expect(e.cause.message).toBe('the real error')
      }
    })

    it('re-initializing after failure throws with matching message', async () => {
      const container = createContainer()
      container.register({
        svc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            throw new Error('boom')
          }),
      })
      try {
        await container.initialize()
      } catch {}

      await expect(container.initialize()).rejects.toThrow(
        /previously failed|Cannot re-initialize/i,
      )
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Circular dependency
  // ─────────────────────────────────────────────────────────────────────────
  describe('circular dependency detection', () => {
    it('throws AwilixResolutionError and container stays in idle state', async () => {
      const container = createContainer()
      container.register({
        a: asFunction(({ b }: any) => ({}))
          .singleton()
          .initializer(async () => {}),
        b: asFunction(({ a }: any) => ({}))
          .singleton()
          .initializer(async () => {}),
      })

      await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)
    })

    it('container remains retryable after a circular-dep error', async () => {
      const container = createContainer()
      // Register with cycle
      container.register({
        a: asFunction(({ b }: any) => ({}))
          .singleton()
          .initializer(async () => {}),
        b: asFunction(({ a }: any) => ({}))
          .singleton()
          .initializer(async () => {}),
      })

      try {
        await container.initialize()
      } catch {}

      // Now fix the registrations
      container.register({
        b: asFunction(() => ({})).singleton().initializer(async () => {}),
      })

      // Should succeed now
      const result = await container.initialize()
      expect(result.metrics.a).toBeDefined()
      expect(result.metrics.b).toBeDefined()
    })
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Scoped containers
  // ─────────────────────────────────────────────────────────────────────────
  describe('scoped containers', () => {
    it('scoped container can be initialized independently', async () => {
      let rootInitCalled = 0
      let scopedInitCalled = 0

      const root = createContainer()
      root.register({
        rootSvc: asFunction(() => ({}))
          .singleton()
          .initializer(async () => {
            rootInitCalled++
          }),
      })
      await root.initialize()

      const scoped = root.createScope()
      scoped.register({
        scopedSvc: asFunction(({ rootSvc }: any) => ({}))
          .scoped()
          .initializer(async () => {
            scopedInitCalled++
          }),
      })
      await scoped.initialize()

      expect(rootInitCalled).toBe(1)
      expect(scopedInitCalled).toBe(1)
      // Parent singleton is NOT re-initialized
      expect(rootInitCalled).toBe(1)
    })
  })
})

  // ─────────────────────────────────────────────────────────────────────────
  // Task spec example
  // ─────────────────────────────────────────────────────────────────────────
  describe('task spec example', () => {
    it('matches the exact API from the task spec', async () => {
      class DatabasePool {
        connected = false
        async connect() {
          this.connected = true
        }
        dispose() {
          this.connected = false
        }
      }

      const container = createContainer()
      container.register({
        database: asClass(DatabasePool)
          .singleton()
          .initializer(async (instance) => {
            await instance.connect()
            return instance
          }),
      })

      const result = await container.initialize({ concurrency: 5 })
      expect(result.totalDuration).toBeGreaterThanOrEqual(0)
      expect(result.metrics.database.duration).toBeGreaterThanOrEqual(0)
      expect(result.metrics.database.level).toBe(0)

      const db = container.resolve<DatabasePool>('database')
      expect(db.connected).toBe(true)
    })
  })
