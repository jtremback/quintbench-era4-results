import * as util from 'util'
import {
  AwilixRegistrationError,
  AwilixResolutionError,
  AwilixTypeError,
  AwilixInitializationError,
  AwilixNotInitializedError,
} from './errors'
import { InjectionMode, InjectionModeType } from './injection-mode'
import { Lifetime, LifetimeType, isLifetimeLonger } from './lifetime'
import { GlobWithOptions, listModules } from './list-modules'
import { importModule } from './load-module-native.js'
import {
  LoadModulesOptions,
  LoadModulesResult,
  loadModules as realLoadModules,
} from './load-modules'
import {
  BuildResolverOptions,
  Constructor,
  DisposableResolver,
  InitializableResolverOptions,
  Resolver,
  asClass,
  asFunction,
} from './resolvers'
import { isClass, last, nameValueToObject } from './utils'

/**
 * The container returned from createContainer has some methods and properties.
 * @interface AwilixContainer
 */
export interface AwilixContainer<Cradle extends object = any> {
  /**
   * Options the container was configured with.
   */
  options: ContainerOptions
  /**
   * The proxy injected when using `PROXY` injection mode.
   * Can be used as-is.
   */
  readonly cradle: Cradle
  /**
   * Getter for the rolled up registrations that merges the container family tree.
   */
  readonly registrations: RegistrationHash
  /**
   * Resolved modules cache.
   */
  readonly cache: Map<string | symbol, CacheEntry>
  /**
   * Creates a scoped container with this one as the parent.
   */
  createScope<T extends object = object>(): AwilixContainer<Cradle & T>
  /**
   * Used by `util.inspect`.
   */
  inspect(depth: number, opts?: any): string
  /**
   * Binds `lib/loadModules` to this container, and provides
   * real implementations of it's dependencies.
   *
   * Additionally, any modules using the `dependsOn` API
   * will be resolved.
   *
   * @see src/load-modules.ts documentation.
   */
  loadModules<ESM extends boolean = false>(
    globPatterns: Array<string | GlobWithOptions>,
    options?: LoadModulesOptions<ESM>,
  ): ESM extends false ? this : Promise<this>

  /**
   * Adds a single registration that using a pre-constructed resolver.
   */
  register<T>(name: string | symbol, registration: Resolver<T>): this
  /**
   * Pairs resolvers to registration names and registers them.
   */
  register(nameAndRegistrationPair: NameAndRegistrationPair<Cradle>): this
  /**
   * Resolves the registration with the given name.
   *
   * @param  {string} name
   * The name of the registration to resolve.
   *
   * @return {*}
   * Whatever was resolved.
   */
  resolve<K extends keyof Cradle>(
    name: K,
    resolveOptions?: ResolveOptions,
  ): Cradle[K]
  /**
   * Resolves the registration with the given name.
   *
   * @param  {string} name
   * The name of the registration to resolve.
   *
   * @return {*}
   * Whatever was resolved.
   */
  resolve<T>(name: string | symbol, resolveOptions?: ResolveOptions): T
  /**
   * Checks if the registration with the given name exists.
   *
   * @param {string | symbol} name
   * The name of the registration to resolve.
   *
   * @return {boolean}
   * Whether or not the registration exists.
   */
  hasRegistration(name: string | symbol): boolean
  /**
   * Recursively gets a registration by name if it exists in the
   * current container or any of its' parents.
   *
   * @param name {string | symbol} The registration name.
   */
  getRegistration<K extends keyof Cradle>(name: K): Resolver<Cradle[K]> | null
  /**
   * Recursively gets a registration by name if it exists in the
   * current container or any of its' parents.
   *
   * @param name {string | symbol} The registration name.
   */
  getRegistration<T = unknown>(name: string | symbol): Resolver<T> | null
  /**
   * Given a resolver, class or function, builds it up and returns it.
   * Does not cache it, this means that any lifetime configured in case of passing
   * a resolver will not be used.
   *
   * @param {Resolver|Class|Function} targetOrResolver
   * @param {ResolverOptions} opts
   */
  build<T>(
    targetOrResolver: ClassOrFunctionReturning<T> | Resolver<T>,
    opts?: BuildResolverOptions<T>,
  ): T
  /**
   * Disposes this container and it's children, calling the disposer
   * on all disposable registrations and clearing the cache.
   * Only applies to registrations with `SCOPED` or `SINGLETON` lifetime.
   */
  dispose(): Promise<void>
  /**
   * Initializes all registrations that have initializers in dependency order.
   * Services at the same dependency level are initialized in parallel.
   * Must be called before resolving services that have initializers.
   */
  initialize(options?: InitializeOptions): Promise<InitializeResult>
}

/**
 * Options for container initialization.
 */
export interface InitializeOptions {
  /**
   * Maximum number of concurrent initializations.
   * Defaults to Infinity (no limit).
   */
  concurrency?: number
}

/**
 * Result of container initialization.
 */
export interface InitializeResult {
  /**
   * Metrics for each initialized service.
   */
  metrics: Record<string, ServiceInitMetrics>
  /**
   * Total duration of initialization in milliseconds.
   */
  totalDuration: number
}

/**
 * Metrics for a single service initialization.
 */
export interface ServiceInitMetrics {
  /**
   * Time when initialization started (relative to initialize() call).
   */
  startTime: number
  /**
   * Time when initialization ended (relative to initialize() call).
   */
  endTime: number
  /**
   * Duration of initialization in milliseconds.
   */
  duration: number
  /**
   * Topological level of the service (0 = no dependencies).
   */
  level: number
}

/**
 * Optional resolve options.
 */
export interface ResolveOptions {
  /**
   * If `true` and `resolve` cannot find the requested dependency,
   * returns `undefined` rather than throwing an error.
   */
  allowUnregistered?: boolean
}

/**
 * Cache entry.
 */
export interface CacheEntry<T = any> {
  /**
   * The resolver that resolved the value.
   */
  resolver: Resolver<T>
  /**
   * The resolved value.
   */
  value: T
}

/**
 * Register a Registration
 * @interface NameAndRegistrationPair
 */
export type NameAndRegistrationPair<T> = {
  [U in keyof T]?: Resolver<T[U]>
}

/**
 * Function that returns T.
 */
export type FunctionReturning<T> = (...args: Array<any>) => T

/**
 * A class or function returning T.
 */
export type ClassOrFunctionReturning<T> = FunctionReturning<T> | Constructor<T>

/**
 * The options for the createContainer function.
 */
export interface ContainerOptions {
  require?: (id: string) => any
  injectionMode?: InjectionModeType
  strict?: boolean
}

/**
 * Contains a hash of registrations where the name is the key.
 */
export type RegistrationHash = Record<string | symbol | number, Resolver<any>>

export type ResolutionStack = Array<{
  name: string | symbol
  lifetime: LifetimeType
}>

/**
 * Family tree symbol.
 */
const FAMILY_TREE = Symbol('familyTree')

/**
 * Roll Up Registrations symbol.
 */
const ROLL_UP_REGISTRATIONS = Symbol('rollUpRegistrations')

/**
 * The string representation when calling toString.
 */
const CRADLE_STRING_TAG = 'AwilixContainerCradle'

/**
 * Creates an Awilix container instance.
 *
 * @param {Function} options.require The require function to use. Defaults to require.
 *
 * @param {string} options.injectionMode The mode used by the container to resolve dependencies.
 * Defaults to 'Proxy'.
 *
 * @param {boolean} options.strict True if the container should run in strict mode with additional
 * validation for resolver configuration correctness. Defaults to false.
 *
 * @return {AwilixContainer<T>} The container.
 */
export function createContainer<T extends object = any>(
  options: ContainerOptions = {},
): AwilixContainer<T> {
  return createContainerInternal(options)
}

function createContainerInternal<
  T extends object = any,
  U extends object = any,
>(
  options: ContainerOptions,
  parentContainer?: AwilixContainer<U>,
  parentResolutionStack?: ResolutionStack,
): AwilixContainer<T> {
  options = {
    injectionMode: InjectionMode.PROXY,
    strict: false,
    ...options,
  }

  /**
   * Tracks the names and lifetimes of the modules being resolved. Used to detect circular
   * dependencies and, in strict mode, lifetime leakage issues.
   */
  const resolutionStack: ResolutionStack = parentResolutionStack ?? []

  // Internal registration store for this container.
  const registrations: RegistrationHash = {}

  /**
   * The `Proxy` that is passed to functions so they can resolve their dependencies without
   * knowing where they come from. I call it the "cradle" because
   * it is where registered things come to life at resolution-time.
   */
  const cradle = new Proxy(
    {
      [util.inspect.custom]: toStringRepresentationFn,
    },
    {
      /**
       * The `get` handler is invoked whenever a get-call for `container.cradle.*` is made.
       *
       * @param  {object} _target
       * The proxy target. Irrelevant.
       *
       * @param  {string} name
       * The property name.
       *
       * @return {*}
       * Whatever the resolve call returns.
       */
      get: (_target: object, name: string): any => resolve(name),

      /**
       * Setting things on the cradle throws an error.
       *
       * @param  {object} target
       * @param  {string} name
       */
      set: (_target, name: string) => {
        throw new Error(
          `Attempted setting property "${
            name as any
          }" on container cradle - this is not allowed.`,
        )
      },

      /**
       * Used for `Object.keys`.
       */
      ownKeys() {
        return Array.from(cradle as any)
      },

      /**
       * Used for `Object.keys`.
       */
      getOwnPropertyDescriptor(target, key) {
        const regs = rollUpRegistrations()
        if (Object.getOwnPropertyDescriptor(regs, key)) {
          return {
            enumerable: true,
            configurable: true,
          }
        }

        return undefined
      },
    },
  ) as T

  type InitializationState = 'UNINITIALIZED' | 'INITIALIZING' | 'INITIALIZED' | 'FAILED'
  let initializationState: InitializationState = 'UNINITIALIZED'
  const initializedServices: Set<string | symbol> = new Set()

  // The container being exposed.
  const container = {
    options,
    cradle,
    inspect,
    cache: new Map<string | symbol, CacheEntry>(),
    loadModules,
    createScope,
    register: register as any,
    build,
    resolve,
    hasRegistration,
    dispose,
    getRegistration,
    initialize,
    [util.inspect.custom]: inspect,
    [ROLL_UP_REGISTRATIONS!]: rollUpRegistrations,
    get registrations() {
      return rollUpRegistrations()
    },
  }

  // Track the family tree.
  const familyTree: Array<AwilixContainer> = parentContainer
    ? [container].concat((parentContainer as any)[FAMILY_TREE])
    : [container]

  // Save it so we can access it from a scoped container.
  ;(container as any)[FAMILY_TREE] = familyTree

  // We need a reference to the root container,
  // so we can retrieve and store singletons.
  const rootContainer = last(familyTree)

  return container

  /**
   * Used by util.inspect (which is used by console.log).
   */
  function inspect(): string {
    return `[AwilixContainer (${
      parentContainer ? 'scoped, ' : ''
    }registrations: ${Object.keys(container.registrations).length})]`
  }

  /**
   * Rolls up registrations from the family tree.
   *
   * This can get pretty expensive. Only used when
   * iterating the cradle proxy, which is not something
   * that should be done in day-to-day use, mostly for debugging.
   *
   * @param {boolean} bustCache
   * Forces a recomputation.
   *
   * @return {object}
   * The merged registrations object.
   */
  function rollUpRegistrations(): RegistrationHash {
    return {
      ...(parentContainer && (parentContainer as any)[ROLL_UP_REGISTRATIONS]()),
      ...registrations,
    }
  }

  /**
   * Used for providing an iterator to the cradle.
   */
  function* cradleIterator() {
    const registrations = rollUpRegistrations()
    for (const registrationName in registrations) {
      yield registrationName
    }
  }

  /**
   * Creates a scoped container.
   *
   * @return {object}
   * The scoped container.
   */
  function createScope<P extends object>(): AwilixContainer<P & T> {
    return createContainerInternal(
      options,
      container as AwilixContainer<T>,
      resolutionStack,
    )
  }

  /**
   * Adds a registration for a resolver.
   */
  function register(arg1: any, arg2: any): AwilixContainer<T> {
    const obj = nameValueToObject(arg1, arg2)
    const keys = [...Object.keys(obj), ...Object.getOwnPropertySymbols(obj)]

    for (const key of keys) {
      const resolver = obj[key as any] as Resolver<any>
      // If strict mode is enabled, check to ensure we are not registering a singleton on a non-root
      // container.
      if (options.strict && resolver.lifetime === Lifetime.SINGLETON) {
        if (parentContainer) {
          throw new AwilixRegistrationError(
            key,
            'Cannot register a singleton on a scoped container.',
          )
        }
      }

      registrations[key as any] = resolver
    }

    return container
  }

  /**
   * Returned to `util.inspect` and Symbol.toStringTag when attempting to resolve
   * a custom inspector function on the cradle.
   */
  function toStringRepresentationFn() {
    return Object.prototype.toString.call(cradle)
  }

  /**
   * Recursively gets a registration by name if it exists in the
   * current container or any of its' parents.
   *
   * @param name {string | symbol} The registration name.
   */
  function getRegistration(name: string | symbol) {
    const resolver = registrations[name]
    if (resolver) {
      return resolver
    }

    if (parentContainer) {
      return parentContainer.getRegistration(name)
    }

    return null
  }

  /**
   * Resolves the registration with the given name.
   *
   * @param {string | symbol} name
   * The name of the registration to resolve.
   *
   * @param {ResolveOptions} resolveOpts
   * The resolve options.
   *
   * @return {any}
   * Whatever was resolved.
   */
  function resolve(name: string | symbol, resolveOpts?: ResolveOptions): any {
    resolveOpts = resolveOpts || {}

    try {
      // Grab the registration by name.
      const resolver = getRegistration(name)
      if (resolutionStack.some(({ name: parentName }) => parentName === name)) {
        throw new AwilixResolutionError(
          name,
          resolutionStack,
          'Cyclic dependencies detected.',
        )
      }

      // Used in JSON.stringify.
      if (name === 'toJSON') {
        return toStringRepresentationFn
      }

      // Used in console.log.
      if (name === 'constructor') {
        return createContainer
      }

      if (!resolver) {
        // Checks for some edge cases.
        switch (name) {
          // The following checks ensure that console.log on the cradle does not
          // throw an error (issue #7).
          case util.inspect.custom:
          case 'inspect':
          case 'toString':
            return toStringRepresentationFn
          case Symbol.toStringTag:
            return CRADLE_STRING_TAG
          // Edge case: Promise unwrapping will look for a "then" property and attempt to call it.
          // Return undefined so that we won't cause a resolution error. (issue #109)
          case 'then':
            return undefined
          // When using `Array.from` or spreading the cradle, this will
          // return the registration names.
          case Symbol.iterator:
            return cradleIterator
        }

        if (resolveOpts.allowUnregistered) {
          return undefined
        }

        throw new AwilixResolutionError(name, resolutionStack)
      }

      const lifetime = resolver.lifetime || Lifetime.TRANSIENT

      // Check if this resolver has an initializer and the container hasn't been initialized yet
      const resolverWithInit = resolver as Resolver<any> & InitializableResolverOptions<any>
      if (
        resolverWithInit.init &&
        initializationState !== 'INITIALIZED' &&
        initializationState !== 'INITIALIZING'
      ) {
        throw new AwilixNotInitializedError(name)
      }

      // if we are running in strict mode, this resolver is not explicitly marked leak-safe, and any
      // of the parents have a shorter lifetime than the one requested, throw an error.
      if (options.strict && !resolver.isLeakSafe) {
        const maybeLongerLifetimeParentIndex = resolutionStack.findIndex(
          ({ lifetime: parentLifetime }) =>
            isLifetimeLonger(parentLifetime, lifetime),
        )
        if (maybeLongerLifetimeParentIndex > -1) {
          throw new AwilixResolutionError(
            name,
            resolutionStack,
            `Dependency '${name.toString()}' has a shorter lifetime than its ancestor: '${resolutionStack[
              maybeLongerLifetimeParentIndex
            ].name.toString()}'`,
          )
        }
      }

      // Pushes the currently-resolving module information onto the stack
      resolutionStack.push({ name, lifetime })

      // Do the thing
      let cached: CacheEntry | undefined
      let resolved
      switch (lifetime) {
        case Lifetime.TRANSIENT:
          // Transient lifetime means resolve every time.
          resolved = resolver.resolve(container)
          break
        case Lifetime.SINGLETON:
          // Singleton lifetime means cache at all times, regardless of scope.
          cached = rootContainer.cache.get(name)
          if (!cached) {
            // if we are running in strict mode, perform singleton resolution using the root
            // container only.
            resolved = resolver.resolve(
              options.strict ? rootContainer : container,
            )
            rootContainer.cache.set(name, { resolver, value: resolved })
          } else {
            resolved = cached.value
          }
          break
        case Lifetime.SCOPED:
          // Scoped lifetime means that the container
          // that resolves the registration also caches it.
          // If this container cache does not have it,
          // resolve and cache it rather than using the parent
          // container's cache.
          cached = container.cache.get(name)
          if (cached !== undefined) {
            // We found one!
            resolved = cached.value
            break
          }

          // If we still have not found one, we need to resolve and cache it.
          resolved = resolver.resolve(container)
          container.cache.set(name, { resolver, value: resolved })
          break
        default:
          throw new AwilixResolutionError(
            name,
            resolutionStack,
            `Unknown lifetime "${resolver.lifetime}"`,
          )
      }
      // Pop it from the stack again, ready for the next resolution
      resolutionStack.pop()
      return resolved
    } catch (err) {
      // When we get an error we need to reset the stack. Mutate the existing array rather than
      // updating the reference to ensure all parent containers' stacks are also updated.
      resolutionStack.length = 0
      throw err
    }
  }

  /**
   * Checks if the registration with the given name exists.
   *
   * @param {string | symbol} name
   * The name of the registration to resolve.
   *
   * @return {boolean}
   * Whether or not the registration exists.
   */
  function hasRegistration(name: string | symbol): boolean {
    return !!getRegistration(name)
  }

  /**
   * Given a registration, class or function, builds it up and returns it.
   * Does not cache it, this means that any lifetime configured in case of passing
   * a registration will not be used.
   *
   * @param {Resolver|Constructor|Function} targetOrResolver
   * @param {ResolverOptions} opts
   */
  function build<T>(
    targetOrResolver: Resolver<T> | ClassOrFunctionReturning<T>,
    opts?: BuildResolverOptions<T>,
  ): T {
    if (targetOrResolver && (targetOrResolver as Resolver<T>).resolve) {
      return (targetOrResolver as Resolver<T>).resolve(container)
    }

    const funcName = 'build'
    const paramName = 'targetOrResolver'
    AwilixTypeError.assert(
      targetOrResolver,
      funcName,
      paramName,
      'a registration, function or class',
      targetOrResolver,
    )
    AwilixTypeError.assert(
      typeof targetOrResolver === 'function',
      funcName,
      paramName,
      'a function or class',
      targetOrResolver,
    )

    const resolver = isClass(targetOrResolver as any)
      ? asClass(targetOrResolver as Constructor<T>, opts)
      : asFunction(targetOrResolver as FunctionReturning<T>, opts)
    return resolver.resolve(container)
  }

  function loadModules<ESM extends boolean = false>(
    globPatterns: Array<string | GlobWithOptions>,
    opts: LoadModulesOptions<ESM>,
  ): ESM extends false ? AwilixContainer : Promise<AwilixContainer>
  /**
   * Binds `lib/loadModules` to this container, and provides
   * real implementations of it's dependencies.
   *
   * Additionally, any modules using the `dependsOn` API
   * will be resolved.
   *
   * @see lib/loadModules.js documentation.
   */
  function loadModules<ESM extends boolean = false>(
    globPatterns: Array<string | GlobWithOptions>,
    opts: LoadModulesOptions<ESM>,
  ): Promise<AwilixContainer> | AwilixContainer {
    const _loadModulesDeps = {
      require:
        options!.require ||
        function (uri) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          return require(uri)
        },
      listModules,
      container,
    }
    if (opts?.esModules) {
      _loadModulesDeps.require = importModule
      return (
        realLoadModules(
          _loadModulesDeps,
          globPatterns,
          opts,
        ) as Promise<LoadModulesResult>
      ).then(() => container)
    } else {
      realLoadModules(_loadModulesDeps, globPatterns, opts)
      return container
    }
  }

  /**
   * Disposes this container and it's children, calling the disposer
   * on all disposable registrations and clearing the cache.
   */
  function dispose(): Promise<void> {
    const entries = Array.from(container.cache.entries())
    container.cache.clear()
    return Promise.all(
      entries.map(([, entry]) => {
        const { resolver, value } = entry
        const disposable = resolver as DisposableResolver<any>
        if (disposable.dispose) {
          return Promise.resolve().then(() => disposable.dispose!(value))
        }
        return Promise.resolve()
      }),
    ).then(() => undefined)
  }

  /**
   * Initializes all registrations that have initializers in dependency order.
   * Services at the same dependency level are initialized in parallel.
   */
  async function initialize(initOptions?: InitializeOptions): Promise<InitializeResult> {
    const globalStartTime = Date.now()
    const metrics: Record<string, ServiceInitMetrics> = {}
    const concurrencyLimit = initOptions?.concurrency ?? Infinity

    // Return cached result if already initialized
    if (initializationState === 'INITIALIZED') {
      return { metrics, totalDuration: 0 }
    }

    if (initializationState === 'FAILED') {
      throw new Error('Container initialization previously failed. Cannot re-initialize.')
    }

    initializationState = 'INITIALIZING'

    // Only look at registrations local to this container, not inherited ones
    const localRegistrations = registrations
    const allRegistrations = rollUpRegistrations()

    const registrationsWithInitializers: Array<{
      name: string | symbol
      resolver: Resolver<any> & InitializableResolverOptions<any>
    }> = []

    for (const name of [
      ...Object.keys(localRegistrations),
      ...Object.getOwnPropertySymbols(localRegistrations),
    ]) {
      const resolver =
        localRegistrations[name as any] as Resolver<any> &
          InitializableResolverOptions<any>
      if (resolver.init) {
        registrationsWithInitializers.push({ name, resolver })
      }
    }

    if (registrationsWithInitializers.length === 0) {
      initializationState = 'INITIALIZED'
      return { metrics, totalDuration: Date.now() - globalStartTime }
    }

    function isAlreadyInitialized(
      name: string | symbol,
      resolver: Resolver<any> & InitializableResolverOptions<any>,
    ): boolean {
      if (initializedServices.has(name)) {
        return true
      }

      const lifetime = resolver.lifetime || Lifetime.TRANSIENT
      if (lifetime === Lifetime.SINGLETON && rootContainer.cache.has(name)) {
        initializedServices.add(name)
        return true
      }
      if (lifetime === Lifetime.SCOPED && container.cache.has(name)) {
        initializedServices.add(name)
        return true
      }

      return false
    }

    // Filter out services that are already initialized (cached)
    const uninitializedRegistrations = registrationsWithInitializers.filter(
      ({ name, resolver }) => !isAlreadyInitialized(name, resolver),
    )

    if (uninitializedRegistrations.length === 0) {
      initializationState = 'INITIALIZED'
      return { metrics, totalDuration: Date.now() - globalStartTime }
    }

    // Build dependency graph and compute topological levels.
    // IMPORTANT: Graph build failures (e.g. cycles) must not transition the container
    // into a failed state, so we must not mark the container as FAILED.
    let levels: Array<Array<string | symbol>>
    try {
      const dependencyGraph = buildDependencyGraph(
        allRegistrations,
        uninitializedRegistrations,
      )
      levels = computeTopologicalLevels(
        dependencyGraph,
        uninitializedRegistrations.map((r) => r.name),
      )
    } catch (err) {
      initializationState = 'UNINITIALIZED'
      throw err
    }

    const successfullyInitialized: Array<{ name: string | symbol; value: any }> = []
    let initError: Error | null = null

    const registrationByName = new Map<
      string | symbol,
      Resolver<any> & InitializableResolverOptions<any>
    >()
    for (const { name, resolver } of registrationsWithInitializers) {
      registrationByName.set(name, resolver)
    }

    try {
      // Process each level in order
      for (let levelIndex = 0; levelIndex < levels.length; levelIndex++) {
        const levelServices = levels[levelIndex]

        // Initialize all services in this level in parallel (with concurrency limit)
        const levelResults = await initializeLevelWithConcurrency(levelServices, levelIndex)

        // Check if any service in this level failed
        if (levelResults.error) {
          initError = levelResults.error
          break
        }
      }

      if (initError) {
        throw initError
      }

      initializationState = 'INITIALIZED'
      return { metrics, totalDuration: Date.now() - globalStartTime }
    } catch (err) {
      initializationState = 'FAILED'

      // Rollback: dispose all successfully initialized services in reverse order
      for (let i = successfullyInitialized.length - 1; i >= 0; i--) {
        const { name, value } = successfullyInitialized[i]
        const resolver = allRegistrations[name as any] as DisposableResolver<any>
        if (resolver.dispose) {
          try {
            await resolver.dispose(value)
          } catch {
            // Ignore dispose errors during rollback
          }
        }
      }

      throw err
    }

    async function initializeLevelWithConcurrency(
      levelServices: Array<string | symbol>,
      levelIndex: number,
    ): Promise<{ error: Error | null }> {
      const servicesToInit = levelServices.filter((name) => {
        const registration = registrationByName.get(name)
        if (!registration) return false
        return !isAlreadyInitialized(name, registration)
      })

      if (servicesToInit.length === 0) {
        return { error: null }
      }

      // Create a semaphore for concurrency control
      const semaphore = createSemaphore(concurrencyLimit)
      const inFlightPromises: Array<
        Promise<{ name: string | symbol; success: boolean; error?: Error }>
      > = []
      let firstError: Error | null = null

      for (const name of servicesToInit) {
        const registration = registrationByName.get(name)
        if (!registration || !registration.init) continue

        const initPromise = semaphore.acquire().then(async (release) => {
          const startTime = Date.now() - globalStartTime
          try {
            const value = resolve(name, { allowUnregistered: false })

            const returnedValue = await registration.init!(value)

            if (returnedValue !== undefined && returnedValue !== value) {
              const lifetime = registration.lifetime || Lifetime.TRANSIENT
              if (lifetime === Lifetime.SINGLETON) {
                rootContainer.cache.set(name, {
                  resolver: registration as any,
                  value: returnedValue,
                })
              } else if (lifetime === Lifetime.SCOPED) {
                container.cache.set(name, {
                  resolver: registration as any,
                  value: returnedValue,
                })
              }
            }

            const finalValue = returnedValue !== undefined ? returnedValue : value

            const endTime = Date.now() - globalStartTime
            const nameStr = name.toString()
            metrics[nameStr] = {
              startTime,
              endTime,
              duration: endTime - startTime,
              level: levelIndex,
            }

            successfullyInitialized.push({ name, value: finalValue })
            initializedServices.add(name)

            return { name, success: true }
          } catch (err) {
            const endTime = Date.now() - globalStartTime
            const nameStr = name.toString()
            metrics[nameStr] = {
              startTime,
              endTime,
              duration: endTime - startTime,
              level: levelIndex,
            }

            if (!firstError) {
              firstError = new AwilixInitializationError(name, err as Error)
            }
            return { name, success: false, error: err as Error }
          } finally {
            release()
          }
        })

        inFlightPromises.push(initPromise)
      }

      // Wait for all in-flight initializations to complete
      await Promise.all(inFlightPromises)

      return { error: firstError }
    }
  }

  /**
   * Creates a simple semaphore for concurrency control.
   */
  function createSemaphore(limit: number): { acquire: () => Promise<() => void> } {
    let currentCount = 0
    const waitQueue: Array<() => void> = []

    return {
      acquire: () => {
        return new Promise<() => void>((resolve) => {
          const tryAcquire = () => {
            if (currentCount < limit) {
              currentCount++
              resolve(() => {
                currentCount--
                if (waitQueue.length > 0) {
                  const next = waitQueue.shift()!
                  next()
                }
              })
            } else {
              waitQueue.push(tryAcquire)
            }
          }
          tryAcquire()
        })
      },
    }
  }

  /**
   * Computes topological levels for parallel initialization.
   * Level 0 = services with no dependencies
   * Level N = services whose dependencies are all in levels < N
   */
  function computeTopologicalLevels(
    graph: Map<string | symbol, Set<string | symbol>>,
    nodes: Array<string | symbol>,
  ): Array<Array<string | symbol>> {
    const levels: Array<Array<string | symbol>> = []
    const nodeLevel = new Map<string | symbol, number>()
    const remaining = new Set(nodes)

    // First, compute the level for each node
    while (remaining.size > 0) {
      const currentLevel: Array<string | symbol> = []

      for (const node of remaining) {
        const deps = graph.get(node) || new Set()
        let maxDepLevel = -1
        let allDepsResolved = true

        for (const dep of deps) {
          if (remaining.has(dep)) {
            // Dependency not yet assigned a level
            allDepsResolved = false
            break
          }
          const depLevel = nodeLevel.get(dep)
          if (depLevel !== undefined) {
            maxDepLevel = Math.max(maxDepLevel, depLevel)
          }
        }

        if (allDepsResolved) {
          const level = maxDepLevel + 1
          nodeLevel.set(node, level)
          currentLevel.push(node)
        }
      }

      if (currentLevel.length === 0 && remaining.size > 0) {
        // Cycle detected
        throw new AwilixResolutionError(
          Array.from(remaining)[0],
          [],
          'Cyclic dependencies detected during initialization.',
        )
      }

      // Remove processed nodes from remaining
      for (const node of currentLevel) {
        remaining.delete(node)
      }
    }

    // Group nodes by level
    const maxLevel = Math.max(...Array.from(nodeLevel.values()), -1)
    for (let i = 0; i <= maxLevel; i++) {
      levels.push([])
    }
    for (const [node, level] of nodeLevel) {
      levels[level].push(node)
    }

    return levels
  }

  /**
   * Builds a dependency graph for registrations with initializers.
   */
  function buildDependencyGraph(
    allRegistrations: RegistrationHash,
    registrationsWithInitializers: Array<{ name: string | symbol; resolver: Resolver<any> }>
  ): Map<string | symbol, Set<string | symbol>> {
    const graph = new Map<string | symbol, Set<string | symbol>>()
    const namesWithInitializers = new Set(registrationsWithInitializers.map(r => r.name))

    for (const { name } of registrationsWithInitializers) {
      graph.set(name, new Set())
    }

    for (const { name } of registrationsWithInitializers) {
      const dependencies = discoverDependencies(name, allRegistrations)
      for (const dep of dependencies) {
        if (namesWithInitializers.has(dep) && dep !== name) {
          graph.get(name)!.add(dep)
        }
      }
    }

    return graph
  }

  /**
   * Discovers dependencies of a registration by analyzing the resolver.
   */
  function discoverDependencies(
    name: string | symbol,
    allRegistrations: RegistrationHash
  ): Set<string | symbol> {
    const result = new Set<string | symbol>()
    const resolver = allRegistrations[name as any] as
      | (Resolver<any> & InitializableResolverOptions<any>)
      | undefined

    if (!resolver) return result

    const deps = resolver.dependencies || []
    for (const dep of deps) {
      const depName: string | symbol = dep.name
      if (allRegistrations[depName as any]) {
        result.add(depName)
      }
    }

    return result
  }

}
