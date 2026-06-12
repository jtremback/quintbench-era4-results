/**
 * Specification-adherence tests matching the exact API and behavior
 * described in the task description.
 */
import { createContainer } from '../container'
import {
  AwilixInitializationError,
  AwilixNotInitializedError,
  AwilixResolutionError,
} from '../errors'
import { InjectionMode } from '../injection-mode'
import { asClass, asFunction } from '../resolvers'

// Task spec API example:
//   container.register({
//     database: asClass(DatabasePool)
//       .singleton()
//       .initializer(async (instance) => {
//         await instance.connect()
//         return instance
//       }),
//   })
//   const result = await container.initialize({ concurrency: 5 })
//   console.log(result.totalDuration)
//   console.log(result.metrics.database.duration)
//   console.log(result.metrics.database.level)

class DatabasePool {
  connected = false
  async connect() {
    this.connected = true
  }
}

describe('spec: API surface', () => {
  it('API matches the specified shape exactly', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })

    container.register({
      database: asClass(DatabasePool)
        .singleton()
        .initializer(async (instance) => {
          await instance.connect()
          return instance
        }),
    })

    const result = await container.initialize({ concurrency: 5 })

    // Required result shape
    expect(typeof result.totalDuration).toBe('number')
    expect(typeof result.metrics.database.duration).toBe('number')
    expect(typeof result.metrics.database.level).toBe('number')
    expect(result.metrics.database.level).toBe(0)
    expect(container.resolve<DatabasePool>('database').connected).toBe(true)
  })
})

describe('spec: Error handling', () => {
  it('AwilixNotInitializedError message contains "not initialized"', () => {
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({})).singleton().initializer(async () => {}),
    })
    expect(() => container.resolve('svc')).toThrow(AwilixNotInitializedError)
    try {
      container.resolve('svc')
    } catch (e: any) {
      expect(e.message.toLowerCase()).toContain('not initialized')
    }
  })

  it('AwilixInitializationError message contains the registration name', async () => {
    const container = createContainer()
    container.register({
      mySpecialService: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          throw new Error('boom')
        }),
    })
    const err = await container.initialize().catch((e) => e)
    expect(err).toBeInstanceOf(AwilixInitializationError)
    expect(err.message).toContain('mySpecialService')
    expect(err.message).toContain('boom')
  })

  it('AwilixInitializationError.cause is the original error', async () => {
    const container = createContainer()
    const originalErr = new Error('original')
    container.register({
      svc: asFunction(() => ({}))
        .singleton()
        .initializer(async () => {
          throw originalErr
        }),
    })
    const err = await container.initialize().catch((e) => e)
    expect(err.cause).toBe(originalErr)
  })

  it('re-initialization after failure matches /previously failed|Cannot re-initialize/', async () => {
    const container = createContainer()
    container.register({
      svc: asFunction(() => ({})).singleton().initializer(async () => {
        throw new Error('fail')
      }),
    })
    await container.initialize().catch(() => {})
    const err = await container.initialize().catch((e) => e)
    expect(/previously failed|Cannot re-initialize/i.test(err.message)).toBe(true)
  })

  it('circular deps throw AwilixResolutionError not AwilixInitializationError', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      a: asFunction((b: object) => ({})).singleton().initializer(async () => {}),
      b: asFunction((a: object) => ({})).singleton().initializer(async () => {}),
    })
    const err = await container.initialize().catch((e) => e)
    expect(err).toBeInstanceOf(AwilixResolutionError)
    expect(err).not.toBeInstanceOf(AwilixInitializationError)
  })

  it('circular dep error does NOT put container in failed state - retry is possible', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      a: asFunction((b: object) => ({})).singleton().initializer(async () => {}),
      b: asFunction((a: object) => ({})).singleton().initializer(async () => {}),
    })
    // First call: circular dep → throws AwilixResolutionError
    await expect(container.initialize()).rejects.toThrow(AwilixResolutionError)

    // Fix the registrations (remove the cycle)
    container.register({
      a: asFunction(() => ({})).singleton().initializer(async () => {}),
      b: asFunction(() => ({})).singleton().initializer(async () => {}),
    })
    // Second call should succeed
    await expect(container.initialize()).resolves.toBeDefined()
  })
})
