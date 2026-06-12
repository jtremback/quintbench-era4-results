import * as util from 'util'
import {
  AwilixInitializationError,
  AwilixNotInitializedError,
  AwilixRegistrationError,
  AwilixResolutionError,
  AwilixTypeError,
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
  Resolver,
  asClass,
  asFunction,
} from './resolvers'
import { parseParameterList } from './param-parser'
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
   * Initializes all registered services that have an initializer function,
   * respecting the dependency graph by processing them in topological order (levels).
   * Services at the same level are initialized in parallel up to `concurrency` limit.
   *
   * On failure, already-initialized services are disposed in reverse initialization order.
   * This method is idempotent: calling it multiple times after success returns immediately.
   *
   * @throws {AwilixInitializationError} if any initializer throws/rejects
   */
  initialize(options?: InitializeOptions): Promise<InitializeResult>
  /**
   * Disposes this container and it's children, calling the disposer
   * on all disposable registrations and clearing the cache.
   * Only applies to registrations with `SCOPED` or `SINGLETON` lifetime.
   */
  dispose(): Promise<void>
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

/**
 * Options for the initialize() method.
 */
export interface InitializeOptions {
  /**
   * Maximum number of parallel initializations within a single level.
   * Defaults to unlimited.
   */
  concurrency?: number
}

/**
 * Per-service initialization metrics.
 */
export interface ServiceInitMetrics {
  /**
   * Time taken in milliseconds to initialize the service.
   */
  duration: number
  /**
   * Dependency level the service was initialized at (0 = no deps with initializers).
   */
  level: number
}

/**
 * Result of a successful container.initialize() call.
 */
export interface InitializeResult {
  /**
   * Total duration of the initialization in milliseconds.
   */
  totalDuration: number
  /**
   * Per-service initialization metrics, keyed by service name.
   */
  metrics: Record<string, ServiceInitMetrics>
}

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
 * Symbols for exposing initialization state across scoped containers.
 */
const INIT_SVCS_SYMBOL = Symbol('initializedServices')
const INIT_NOW_SYMBOL = Symbol('initializingNow')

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

  // ── Initialization state ──────────────────────────────────────────────────
  // Tracks the lifecycle of container.initialize()
  let initStatus: 'idle' | 'done' | 'failed' = 'idle'
  // Services whose initializer has been successfully called
  const initializedServices = new Set<string | symbol>()
  // Services currently being resolved inside initialize() (bypass init-check)
  const initializingNow = new Set<string | symbol>()
  // Cached result from a successful initialize() call (for idempotency)
  let cachedInitResult: InitializeResult | null = null
  // ─────────────────────────────────────────────────────────────────────────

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
    initialize,
    getRegistration,
    [util.inspect.custom]: inspect,
    [ROLL_UP_REGISTRATIONS!]: rollUpRegistrations,
    [INIT_SVCS_SYMBOL]: initializedServices,
    [INIT_NOW_SYMBOL]: initializingNow,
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

      // Check if a service with an initializer is being resolved before initialize() ran.
      // We must check the container that "owns" the service's cache (singleton → root,
      // scoped → current container).
      if (resolver && (resolver as any).initializerFn) {
        const lifetime = resolver.lifetime || Lifetime.TRANSIENT
        // Only enforce the check for non-transient lifetimes; transients are resolved fresh
        // every time and don't participate in the initialization phase.
        if (lifetime !== Lifetime.TRANSIENT) {
          const ownerContainer =
            lifetime === Lifetime.SINGLETON ? rootContainer : container
          const ownerInitSvcs = (ownerContainer as any)[
            INIT_SVCS_SYMBOL
          ] as Set<string | symbol>
          const ownerInitNow = (ownerContainer as any)[
            INIT_NOW_SYMBOL
          ] as Set<string | symbol>
          if (
            ownerInitSvcs &&
            !ownerInitSvcs.has(name) &&
            !(ownerInitNow && ownerInitNow.has(name))
          ) {
            throw new AwilixNotInitializedError(name)
          }
        }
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
   * Runs all registered initializer functions in dependency-level order.
   *
   * Design mirrors the Quint model:
   * - level ordering:   services at level N+1 wait for level N to finish
   * - within a level:   parallel up to `concurrency`
   * - on failure:       in-flight services at the failing level are allowed to
   *                     complete before rollback begins
   * - rollback:         dispose already-initialized services in reverse order;
   *                     errors from disposers are swallowed
   * - idempotent:       repeated calls after success return immediately
   * - graph errors:     circular-dep errors from graph construction do NOT
   *                     transition the container into 'failed' state
   */
  async function initialize(
    opts: InitializeOptions = {},
  ): Promise<InitializeResult> {
    // ── Idempotency / state guards ─────────────────────────────────────────
    if (initStatus === 'done') {
      return cachedInitResult!
    }
    if (initStatus === 'failed') {
      throw new Error(
        `Cannot re-initialize: container initialization previously failed.`,
      )
    }

    // ── Step 1: Find all own services that have initializer functions ──────
    // We only look at THIS container's own registrations so scoped containers
    // initialize their own scoped services and leave parent singletons alone.
    const initializableNames = Object.keys(registrations).filter(
      (n) => !!(registrations[n] as any)?.initializerFn,
    )

    if (initializableNames.length === 0) {
      initStatus = 'done'
      cachedInitResult = { totalDuration: 0, metrics: {} }
      return cachedInitResult
    }

    // ── Step 2: Build dependency graph (graph errors don't set initStatus) ─
    const allRegs = rollUpRegistrations()
    const initSet = new Set(initializableNames)

    // Per service: which OTHER initializable-in-this-scope services does it depend on?
    const depMap = new Map<string, string[]>()
    for (const name of initializableNames) {
      const resolver = registrations[name] as any
      // _fn (asFunction) or _type (asClass) stores the original target for dep extraction
      const target: Function | undefined = resolver._type ?? resolver._fn
      let paramNames: string[] = []
      if (target) {
        const parsed = parseDependencies(target)
        paramNames = parsed.map((p) => p.name).filter((n) => initSet.has(n))
      }
      depMap.set(name, paramNames)
    }

    // Cycle detection (DFS) — throws AwilixResolutionError but does NOT set initStatus
    const visiting = new Set<string>()
    const visitDone = new Set<string>()
    function detectCycle(name: string): void {
      if (visitDone.has(name)) return
      if (visiting.has(name)) {
        throw new AwilixResolutionError(name, [], 'Circular dependency detected during initialization graph construction.')
      }
      visiting.add(name)
      for (const dep of depMap.get(name) ?? []) {
        detectCycle(dep)
      }
      visiting.delete(name)
      visitDone.add(name)
    }
    for (const name of initializableNames) {
      detectCycle(name)
    }

    // Compute level for each service (memoised recursion)
    const levelCache = new Map<string, number>()
    function getLevel(name: string): number {
      const cached = levelCache.get(name)
      if (cached !== undefined) return cached
      const deps = depMap.get(name) ?? []
      const level =
        deps.length === 0 ? 0 : Math.max(...deps.map(getLevel)) + 1
      levelCache.set(name, level)
      return level
    }
    for (const name of initializableNames) getLevel(name)

    // Group into ordered level buckets
    const maxLevel = Math.max(...Array.from(levelCache.values()), -1)
    const levelBuckets: string[][] = []
    for (let i = 0; i <= maxLevel; i++) {
      levelBuckets.push(initializableNames.filter((n) => levelCache.get(n) === i))
    }

    // ── Step 3: Run initializers level by level ────────────────────────────
    // We only flip initStatus to 'failed' when an actual initializer throws.
    const concurrency = opts.concurrency ?? Infinity
    const metrics: Record<string, ServiceInitMetrics> = {}
    // Tracks the order services were successfully initialized (for rollback)
    const initializedOrder: string[] = []
    const globalStart = Date.now()

    for (const levelServices of levelBuckets) {
      const levelNum = levelBuckets.indexOf(levelServices)
      let firstFailure: { name: string; cause: Error } | undefined

      await runWithConcurrency(levelServices, concurrency, async (name) => {
        // Don't START new services once a failure in this level has been recorded.
        // (In-flight services that already started continue to completion.)
        if (firstFailure != null) return

        const svcStart = Date.now()
        const resolver = allRegs[name] as any
        const initFn: (instance: any) => Promise<any> | any = resolver.initializerFn

        // Mark this service as "currently initializing" so the resolve() check
        // lets it through before its initializer is complete.
        initializingNow.add(name)
        try {
          // Resolve the underlying instance (constructor/factory runs here)
          const instance = container.resolve(name)

          // Call the user-supplied initializer
          const replacement = await Promise.resolve(initFn(instance))

          // If the initializer returned a non-nullish replacement, update the cache
          if (replacement !== undefined && replacement !== null) {
            const lifetime = resolver.lifetime ?? Lifetime.TRANSIENT
            if (lifetime === Lifetime.SINGLETON) {
              rootContainer.cache.set(name, { resolver, value: replacement })
            } else {
              container.cache.set(name, { resolver, value: replacement })
            }
          }

          // Mark as successfully initialized
          initializingNow.delete(name)
          initializedServices.add(name)
          initializedOrder.push(name)

          metrics[name] = {
            duration: Date.now() - svcStart,
            level: levelNum,
          }
        } catch (err) {
          initializingNow.delete(name)
          if (!firstFailure) {
            firstFailure = { name, cause: err as Error }
          }
          // Do NOT rethrow – let in-flight peers complete before rollback.
        }
      })

      if (firstFailure != null) {
        // All in-flight services at this level have now completed.
        // Rollback: dispose already-initialized services in reverse order.
        initStatus = 'failed'
        await rollbackServices(initializedOrder, allRegs)
        throw new AwilixInitializationError(
          firstFailure.name,
          firstFailure.cause,
        )
      }
    }

    initStatus = 'done'
    cachedInitResult = {
      totalDuration: Date.now() - globalStart,
      metrics,
    }
    return cachedInitResult
  }

  /**
   * Runs `fn` on each item with at most `limit` concurrent executions.
   * Waits for ALL items (including in-flight ones) to settle before resolving.
   * Items that haven't started yet check the provided guard via fn's own logic.
   */
  async function runWithConcurrency<T>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return
    const effectiveLimit = Math.min(limit, items.length)
    let index = 0

    async function worker(): Promise<void> {
      while (index < items.length) {
        const i = index++
        if (i >= items.length) break
        await fn(items[i])
      }
    }

    const workers: Promise<void>[] = []
    for (let w = 0; w < effectiveLimit; w++) {
      workers.push(worker())
    }
    await Promise.all(workers)
  }

  /**
   * Disposes already-initialized services in reverse initialization order.
   * Errors from disposers are swallowed so they don't override the original error.
   */
  async function rollbackServices(
    initializedOrder: string[],
    allRegs: RegistrationHash,
  ): Promise<void> {
    for (let i = initializedOrder.length - 1; i >= 0; i--) {
      const name = initializedOrder[i]
      const resolver = allRegs[name] as DisposableResolver<any>
      if (resolver?.dispose) {
        // Try to get the cached instance to pass to the disposer
        const cacheEntry =
          container.cache.get(name) ?? rootContainer.cache.get(name)
        if (cacheEntry) {
          try {
            await Promise.resolve(resolver.dispose(cacheEntry.value))
          } catch {
            // Suppress disposer errors — original error takes precedence
          }
        }
      }
      // Remove from initializedServices so further resolves throw
      initializedServices.delete(name)
      // Remove from caches
      container.cache.delete(name)
      rootContainer.cache.delete(name)
    }
  }

  /**
   * Parses the dependency parameter names from a function or class.
   * Follows the prototype chain for classes without explicit constructors.
   */
  function parseDependencies(fn: Function): Array<{ name: string; optional: boolean }> {
    const result = parseParameterList(fn.toString())
    if (!result) {
      const parent = Object.getPrototypeOf(fn)
      if (typeof parent === 'function' && parent !== Function.prototype) {
        return parseDependencies(parent)
      }
      return []
    }
    return result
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
}
