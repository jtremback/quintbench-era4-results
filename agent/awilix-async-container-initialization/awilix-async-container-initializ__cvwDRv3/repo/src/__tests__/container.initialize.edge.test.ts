/**
 * Edge case tests for container.initialize()
 */
import { createContainer } from '../container'
import { asClass, asFunction, asValue } from '../resolvers'
import {
  AwilixNotInitializedError,
  AwilixInitializationError,
} from '../errors'

class Service {
  value = 'initial'
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('container.initialize() edge cases', () => {

  test('transient services with no initializer resolve normally', () => {
    const container = createContainer()
    container.register({ svc: asFunction(() => ({ x: 1 })).transient() })
    expect(() => container.resolve('svc')).not.toThrow()
    expect(container.resolve('svc')).toEqual({ x: 1 })
  })

  test('after failed init, services from rollback are removed from cache', async () => {
    const container = createContainer()
    container.register({
      svc1: asClass(Service)
        .singleton()
        .initializer(async (instance) => {
          instance.value = 'initialized'
        }),
      svc2: asFunction(function svc2(svc1: Service) {
        return { svc1 }
      })
        .singleton()
        .classic()
        .initializer(async () => {
          throw new Error('svc2 failed')
        }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)

    // svc1 was rolled back - its cache entry should be gone
    expect(container.cache.has('svc1')).toBe(false)
  })

  test('after rollback, container in failed state prevents resolve of initialized services', async () => {
    const container = createContainer()
    container.register({
      svc: asClass(Service)
        .singleton()
        .initializer(async (instance) => {
          instance.value = 'initialized'
        }),
      failSvc: asFunction(function failSvc(svc: Service) {
        return { svc }
      })
        .singleton()
        .classic()
        .initializer(async () => { throw new Error('fail') }),
    })

    await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
    
    // svc was rolled back, trying to resolve it should throw NotInitializedError
    expect(() => container.resolve('svc')).toThrow(AwilixNotInitializedError)
  })

  test('services that have no initializer in a scoped container can still be resolved', async () => {
    const container = createContainer()
    container.register({
      config: asValue({ debug: true }),
      db: asClass(Service).singleton().initializer(async (i) => i),
    })
    await container.initialize()
    
    const scope = container.createScope()
    // config has no initializer, should be resolvable from scope
    expect(scope.resolve('config')).toEqual({ debug: true })
  })

  test('multi-level chain initializes in order with correct levels', async () => {
    const levels: number[] = []
    const container = createContainer()
    container.register({
      a: asFunction(function a() { return {} }).singleton().classic()
        .initializer(async (i) => { levels.push(0); return i }),
      b: asFunction(function b(a: unknown) { return { a } }).singleton().classic()
        .initializer(async (i) => { levels.push(1); return i }),
      c: asFunction(function c(b: unknown) { return { b } }).singleton().classic()
        .initializer(async (i) => { levels.push(2); return i }),
    })

    const result = await container.initialize()
    expect(levels).toEqual([0, 1, 2])
    expect(result.metrics.a.level).toBe(0)
    expect(result.metrics.b.level).toBe(1)
    expect(result.metrics.c.level).toBe(2)
  })

  test('initializer receiving undefined return keeps original instance', async () => {
    const original = new Service()
    original.value = 'original'
    
    const container = createContainer()
    container.register({
      svc: asClass(Service).singleton()
        .initializer(async (instance) => {
          instance.value = 'mutated'
          // Returns undefined (no return statement)
        }),
    })

    await container.initialize()
    const resolved = container.resolve<Service>('svc')
    // Instance was mutated in-place, still the same object
    expect(resolved.value).toBe('mutated')
  })

  test('concurrency=1 runs initializers sequentially', async () => {
    const order: string[] = []
    const container = createContainer()
    
    container.register({
      svc1: asClass(Service).singleton()
        .initializer(async () => {
          order.push('svc1-start')
          await delay(20)
          order.push('svc1-end')
        }),
      svc2: asClass(Service).singleton()
        .initializer(async () => {
          order.push('svc2-start')
          await delay(20)
          order.push('svc2-end')
        }),
    })

    await container.initialize({ concurrency: 1 })

    // With concurrency=1, they must run sequentially
    const svc1Start = order.indexOf('svc1-start')
    const svc1End = order.indexOf('svc1-end')
    const svc2Start = order.indexOf('svc2-start')
    const svc2End = order.indexOf('svc2-end')
    
    // Either svc1 completes before svc2 starts, or vice versa
    expect(
      (svc1End < svc2Start) || (svc2End < svc1Start)
    ).toBe(true)
  })
})
