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
import { isClass, last, nameValueToObject } from './utils'

/**
 * Metrics for a single service initialization.
 */
export interface ServiceInitMetrics {
  /**
   * How many milliseconds the initializer took.
   */
  duration: number
  /**
   * The dependency level at which this service was initialized.
   */
  level: number
}

/**
 * Options for the initialize() method.
 */
export interface InitializeOptions {
  /**
   * Maximum number of initializers that may run concurrently within a single level.
   * Defaults to Infinity (no limit).
   */
  concurrency?: number
}

/**
 * Result returned by initialize().
 */
export interface InitializeResult {
  /**
   * Total wall-clock duration of the entire initialization in milliseconds.
   */
  totalDuration: number
  /**
   * Per-service metrics keyed by registration name.
   */
  metrics: Record<string, ServiceInitMetrics>
}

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
   * Asynchronously initializes all registered services that have an initializer,
   * respecting the dependency graph for ordering.
   *
   * @param opts Optional initialization options (e.g. concurrency limit).
   * @returns A promise resolving to metrics about the initialization run.
   */
  initialize(opts?: InitializeOptions): Promise<InitializeResult>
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

  // Initialization state
  type InitStatus = 'idle' | 'initializing' | 'done' | 'failed'
  let initStatus: InitStatus = 'idle'
  let initResult: InitializeResult | null = null
  // Track which service names have been successfully initialized (initializer completed)
  const initializedServices = new Set<string | symbol>()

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

      // Check if this service requires initialization but hasn't been initialized yet.
      // We allow resolution during the initialization phase (initStatus === 'initializing')
      // so the initialize() process can resolve services to pass to their initializers.
      const resolverWithInit = resolver as any
      if (
        resolverWithInit.initializerFn &&
        resolver.lifetime !== Lifetime.TRANSIENT &&
        !initializedServices.has(name) &&
        initStatus !== 'initializing'
      ) {
        throw new AwilixNotInitializedError(name)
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

  // =========================================================================
  // initialize() implementation
  // =========================================================================

  /**
   * Builds the initialization levels (topological sort) for services with
   * initializers registered in THIS container (not parent).
   *
   * Throws AwilixResolutionError if circular dependencies are detected.
   * This must NOT change initStatus to 'failed' on error.
   */
  function buildInitializationLevels(): string[][] {
    // All registrations visible to this container (for dependency lookup)
    const allRegs = rollUpRegistrations()

    // Services in THIS container that have initializers and are non-transient
    const initServiceNames = Object.keys(registrations).filter((name) => {
      const r = registrations[name] as any
      return r.initializerFn != null && r.lifetime !== Lifetime.TRANSIENT
    })

    if (initServiceNames.length === 0) {
      return []
    }

    const initServiceSet = new Set(initServiceNames)

    // Build dependency graph: name -> Set of init-service names it depends on
    const deps = new Map<string, Set<string>>()
    for (const name of initServiceNames) {
      const resolver = registrations[name] as any
      const depNames: string[] = resolver._dependencies || []
      const initDeps = new Set<string>()
      for (const dep of depNames) {
        // Only count dependencies that are also init services IN THIS container
        if (initServiceSet.has(dep)) {
          initDeps.add(dep)
        }
      }
      deps.set(name, initDeps)
    }

    // Detect cycles via DFS (white=0, grey=1, black=2)
    const WHITE = 0
    const GREY = 1
    const BLACK = 2
    const colors = new Map<string, number>()
    for (const name of initServiceNames) colors.set(name, WHITE)

    function dfs(name: string, path: string[]): void {
      colors.set(name, GREY)
      for (const dep of deps.get(name)!) {
        if (colors.get(dep) === GREY) {
          // Circular dependency detected - build resolution stack for the error
          const cycleStack: ResolutionStack = [...path, name].map((n) => ({
            name: n,
            lifetime: (allRegs[n] as any)?.lifetime || Lifetime.SINGLETON,
          }))
          throw new AwilixResolutionError(
            dep,
            cycleStack,
            'Cyclic dependencies detected.',
          )
        }
        if (colors.get(dep) === WHITE) {
          dfs(dep, [...path, name])
        }
      }
      colors.set(name, BLACK)
    }

    for (const name of initServiceNames) {
      if (colors.get(name) === WHITE) {
        dfs(name, [])
      }
    }

    // Compute levels using in-degree / Kahn's algorithm
    const inDegree = new Map<string, number>()
    for (const name of initServiceNames) {
      inDegree.set(name, deps.get(name)!.size)
    }

    // Reverse adjacency: dep -> services that depend on it
    const dependents = new Map<string, string[]>()
    for (const name of initServiceNames) {
      dependents.set(name, [])
    }
    for (const [name, depSet] of deps) {
      for (const dep of depSet) {
        dependents.get(dep)!.push(name)
      }
    }

    const levels: string[][] = []
    let queue: string[] = []
    for (const name of initServiceNames) {
      if (inDegree.get(name) === 0) {
        queue.push(name)
      }
    }

    while (queue.length > 0) {
      levels.push([...queue])
      const nextQueue: string[] = []
      for (const name of queue) {
        for (const dependent of dependents.get(name)!) {
          const newDegree = inDegree.get(dependent)! - 1
          inDegree.set(dependent, newDegree)
          if (newDegree === 0) {
            nextQueue.push(dependent)
          }
        }
      }
      queue = nextQueue
    }

    return levels
  }

  /**
   * Update the container's cache with a replacement value for the given name.
   */
  function updateCache(
    name: string | symbol,
    lifetime: LifetimeType,
    resolver: Resolver<any>,
    newValue: unknown,
  ): void {
    if (lifetime === Lifetime.SINGLETON) {
      const existing = rootContainer.cache.get(name)
      if (existing) {
        rootContainer.cache.set(name, { ...existing, value: newValue })
      }
    } else {
      const existing = container.cache.get(name)
      if (existing) {
        container.cache.set(name, { resolver, value: newValue })
      }
    }
  }

  /**
   * Runs the initializer for a single service.
   * Returns the (possibly replaced) instance.
   */
  async function initializeOne(
    name: string,
    level: number,
    metrics: Record<string, ServiceInitMetrics>,
    initializedOrder: string[],
  ): Promise<void> {
    const resolver = registrations[name] as any
    const start = Date.now()

    // Resolve the instance (may use cache if already resolved, or create fresh)
    const instance = container.resolve(name)

    let replacement: unknown
    try {
      replacement = await resolver.initializerFn(instance)
    } catch (cause) {
      throw new AwilixInitializationError(name, cause)
    }

    // If the initializer returned a non-null/undefined replacement, update cache
    if (replacement !== undefined && replacement !== null) {
      updateCache(name, resolver.lifetime || Lifetime.TRANSIENT, resolver, replacement)
    }

    const duration = Date.now() - start
    metrics[name] = { duration, level }
    initializedOrder.push(name)
    initializedServices.add(name)
  }

  /**
   * Initialize all services in a single level, respecting the concurrency limit.
   * If any service fails, others in-flight are allowed to complete before we throw.
   */
  async function initializeLevel(
    services: string[],
    level: number,
    concurrency: number,
    metrics: Record<string, ServiceInitMetrics>,
    initializedOrder: string[],
  ): Promise<void> {
    if (services.length === 0) return

    let idx = 0
    let firstError: Error | null = null
    const numWorkers = Math.min(concurrency, services.length)

    async function worker(): Promise<void> {
      while (true) {
        // Before picking up new work, check if a previous service failed.
        // (But let already-started tasks complete.)
        if (firstError) break

        const myIdx = idx++
        if (myIdx >= services.length) break

        const name = services[myIdx]
        try {
          await initializeOne(name, level, metrics, initializedOrder)
        } catch (err) {
          if (!firstError) {
            firstError = err as Error
          }
          break
        }
      }
    }

    // Launch workers in parallel
    await Promise.all(Array.from({ length: numWorkers }, () => worker()))

    if (firstError) throw firstError
  }

  /**
   * Rolls back (disposes) all initialized services in reverse order.
   * Errors thrown by disposers are swallowed so the original error is preserved.
   */
  async function rollbackInitialization(
    initializedOrder: string[],
  ): Promise<void> {
    // Dispose in reverse initialization order
    for (let i = initializedOrder.length - 1; i >= 0; i--) {
      const name = initializedOrder[i]

      // Find cached entry - could be in root (singleton) or local (scoped) cache
      const entry =
        rootContainer.cache.get(name) ?? container.cache.get(name)

      if (entry) {
        const disposable = entry.resolver as DisposableResolver<any>
        if (disposable.dispose) {
          try {
            await Promise.resolve().then(() =>
              disposable.dispose!(entry.value),
            )
          } catch {
            // Swallow disposer errors during rollback - original error takes precedence
          }
        }
        // Remove from caches
        rootContainer.cache.delete(name)
        container.cache.delete(name)
      }

      // Remove from initialized set
      initializedServices.delete(name)
    }
  }

  /**
   * Asynchronously initializes all registered services that have an initializer,
   * respecting the dependency graph for ordering.
   */
  async function initialize(opts?: InitializeOptions): Promise<InitializeResult> {
    // Idempotent: return cached result if already successfully initialized
    if (initStatus === 'done') {
      return initResult!
    }

    // Disallow re-initialization after failure
    if (initStatus === 'failed') {
      throw new Error(
        'Container previously failed to initialize. Cannot re-initialize a failed container.',
      )
    }

    // Guard against concurrent calls (shouldn't happen in practice in single-threaded JS)
    if (initStatus === 'initializing') {
      throw new Error('Container is currently being initialized.')
    }

    const concurrency = opts?.concurrency ?? Infinity

    // Build the initialization levels BEFORE changing status.
    // If this throws (e.g. circular deps), we stay in 'idle' so caller can retry.
    const levels = buildInitializationLevels()

    // Transition to initializing
    initStatus = 'initializing'

    const metrics: Record<string, ServiceInitMetrics> = {}
    const initializedOrder: string[] = []
    const totalStart = Date.now()

    try {
      for (let levelIdx = 0; levelIdx < levels.length; levelIdx++) {
        await initializeLevel(
          levels[levelIdx],
          levelIdx,
          concurrency,
          metrics,
          initializedOrder,
        )
      }

      initStatus = 'done'
      initResult = {
        totalDuration: Date.now() - totalStart,
        metrics,
      }
      return initResult
    } catch (err) {
      // Rollback: dispose all successfully-initialized services in reverse order
      // Rollback errors don't override the original error
      await rollbackInitialization(initializedOrder)

      initStatus = 'failed'
      throw err
    }
  }
}
