// Check the exact API from the task description
import { createContainer } from '../container'
import { asClass } from '../resolvers'
import {
  AwilixNotInitializedError,
  AwilixInitializationError,
} from '../errors'

class DatabasePool {
  connected = false
  async connect() { this.connected = true }
}

test('task description API works exactly as specified', async () => {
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
  
  // From task: console.log(result.totalDuration)
  expect(typeof result.totalDuration).toBe('number')
  expect(result.totalDuration).toBeGreaterThanOrEqual(0)
  
  // From task: console.log(result.metrics.database.duration)
  expect(typeof result.metrics.database.duration).toBe('number')
  
  // From task: console.log(result.metrics.database.level)
  expect(result.metrics.database.level).toBe(0)
  
  const db = container.resolve<DatabasePool>('database')
  expect(db.connected).toBe(true)
})

test('AwilixInitializationError message contains registration name and original error', async () => {
  const container = createContainer()
  container.register({
    database: asClass(DatabasePool)
      .singleton()
      .initializer(async () => {
        throw new Error('connection refused')
      }),
  })

  let caught: AwilixInitializationError | null = null
  try {
    await container.initialize()
  } catch (err) {
    caught = err as AwilixInitializationError
  }

  expect(caught).toBeInstanceOf(AwilixInitializationError)
  expect(caught!.message).toContain('database')
  expect(caught!.message).toContain('connection refused')
  expect((caught!.cause as Error).message).toBe('connection refused')
})

test('AwilixNotInitializedError message contains "not initialized"', () => {
  const container = createContainer()
  container.register({
    database: asClass(DatabasePool)
      .singleton()
      .initializer(async (instance) => { await instance.connect() }),
  })

  expect(() => container.resolve('database')).toThrow(AwilixNotInitializedError)
  expect(() => container.resolve('database')).toThrow(/not initialized/)
})

test('Re-initialization after failure throws /previously failed|Cannot re-initialize/', async () => {
  const container = createContainer()
  container.register({
    database: asClass(DatabasePool)
      .singleton()
      .initializer(async () => { throw new Error('fail') }),
  })

  await expect(container.initialize()).rejects.toThrow(AwilixInitializationError)
  await expect(container.initialize()).rejects.toThrow(/previously failed|Cannot re-initialize/)
})
