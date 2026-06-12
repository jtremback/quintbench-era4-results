import * as util from 'util'
import {
  AwilixError,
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
  INITIALIZER,
  InitializerFunction,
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
   * Initializes all registered services that have an `.initializer()` set,
   * respecting the dependency graph to determine parallel-safe ordering.
   *
   * - Idempotent: calling it again after success returns the cached result.
   * - After a failure the container enters a terminal failed state; retrying
   *   throws an error matching /previously failed|Cannot re-initialize/.
   * - Circular dependencies are detected before any initializer runs; such
   *   errors do NOT transition the container to failed state, so you can
   *   fix registrations and call initialize() again.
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
 * Options for container.initialize().
 */
export interface InitializeOptions {
  /**
   * Maximum number of initializers to run in parallel within a single level.
   * Defaults to no limit (all services in a level start concurrently).
   */
  concurrency?: number
}

/**
 * Per-service initialization metrics.
 */
export interface ServiceInitMetric {
  /** Time in milliseconds from start of level to completion of this service's initializer. */
  duration: number
  /** The dependency level at which this service was initialized (0-based). */
  level: number
}

/**
 * Result of container.initialize().
 */
export interface InitializeResult {
  /** Total elapsed time in milliseconds for the full initialization. */
  totalDuration: number
  /** Per-service metrics keyed by registration name. */
  metrics: Record<string, ServiceInitMetric>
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

  // ── Initialization state ──────────────────────────────────────────────────
  // Set of service names that have been fully initialized (initializer ran OK).
  const initializedServices = new Set<string>()
  // Set of service names currently being resolved as part of initialization.
  // Used to bypass the "not initialized" guard for the service being set up.
  const initializingServices = new Set<string>()
  // Expose on the container so child/parent containers can see them.
  ;(container as any).__initializedServices = initializedServices
  ;(container as any).__initializingServices = initializingServices

  // Phase of this container's initialization lifecycle.
  type InitPhase = 'idle' | 'initializing' | 'ready' | 'failed'
  let initPhase: InitPhase = 'idle'
  let cachedInitResult: InitializeResult | null = null
  let activeInitPromise: Promise<InitializeResult> | null = null
  // ─────────────────────────────────────────────────────────────────────────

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

      // ── Not-initialized guard ────────────────────────────────────────────
      // If the service has an initializer and has NOT been initialized yet,
      // block the resolve.  The guard is bypassed while the service is being
      // set up (initializingServices) and after it has completed
      // (initializedServices), checked transitively up the family tree.
      if ((resolver as any)[INITIALIZER] && !isServiceInitialized(name as string)) {
        if (resolveOpts.allowUnregistered) return undefined
        throw new AwilixNotInitializedError(name.toString())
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

  // ── Initialization helpers ───────────────────────────────────────────────

  /**
   * Returns true if the named service has been successfully initialized
   * in this container or any ancestor container (needed for singletons
   * initialized at root level that are accessed from a scoped container).
   */
  function isServiceInitialized(name: string): boolean {
    if (initializedServices.has(name)) return true
    if (initializingServices.has(name)) return true
    // Walk up the family tree so that singletons initialized by the root are
    // visible to child scoped containers.
    for (let i = 1; i < familyTree.length; i++) {
      const ancestor = familyTree[i]
      const aInit = (ancestor as any).__initializedServices as
        | Set<string>
        | undefined
      const aInitializing = (ancestor as any).__initializingServices as
        | Set<string>
        | undefined
      if (aInit?.has(name)) return true
      if (aInitializing?.has(name)) return true
    }
    return false
  }

  /**
   * Build dependency levels for all initializable services in this container's
   * OWN registrations.  Returns an ordered array of levels; each level is an
   * array of registration names that can be initialized in parallel.
   *
   * Throws AwilixResolutionError on circular dependencies — intentionally
   * BEFORE we transition initPhase, so the container can be retried.
   */
  function buildInitLevels(): Array<string[]> {
    // Only look at this container's own registrations (not parent's).
    const ownNames = [
      ...Object.keys(registrations),
      ...Object.getOwnPropertySymbols(registrations).map(String),
    ]

    const initializableNames = ownNames.filter(
      (name) => !!(registrations[name] as any)?.[INITIALIZER],
    )

    if (initializableNames.length === 0) return []

    const initializableSet = new Set(initializableNames)

    // Build dep graph: for each service, only edges to OTHER initializable
    // services in this container (parent dependencies are treated as
    // already-satisfied level -1).
    const depGraph = new Map<string, Set<string>>()
    for (const name of initializableNames) {
      const r = registrations[name] as any
      const allDeps: string[] = r?.__deps ?? []
      const initDeps = allDeps.filter((d) => initializableSet.has(d))
      depGraph.set(name, new Set(initDeps))
    }

    // ── Cycle detection via iterative DFS ──────────────────────────────────
    const visited = new Set<string>()
    const onStack = new Set<string>()
    const pathArr: string[] = []

    function dfsVisit(node: string): void {
      if (onStack.has(node)) {
        // Build a meaningful resolution stack for the error.
        const cycleStart = pathArr.indexOf(node)
        const cycle = pathArr.slice(cycleStart).concat(node)
        const stack = cycle.slice(0, -1).map((n) => ({
          name: n as string | symbol,
          lifetime: (registrations[n]?.lifetime ??
            'TRANSIENT') as LifetimeType,
        }))
        throw new AwilixResolutionError(
          node,
          stack,
          'Cyclic dependencies detected during initialization.',
        )
      }
      if (visited.has(node)) return

      visited.add(node)
      onStack.add(node)
      pathArr.push(node)

      for (const dep of depGraph.get(node) ?? []) {
        dfsVisit(dep)
      }

      onStack.delete(node)
      pathArr.pop()
    }

    for (const node of initializableNames) {
      if (!visited.has(node)) {
        dfsVisit(node)
      }
    }

    // ── Level computation (distance from roots) ────────────────────────────
    const levelMap = new Map<string, number>()

    function computeLevel(name: string): number {
      const cached = levelMap.get(name)
      if (cached !== undefined) return cached
      let maxDep = -1
      for (const dep of depGraph.get(name) ?? []) {
        maxDep = Math.max(maxDep, computeLevel(dep))
      }
      const lvl = maxDep + 1
      levelMap.set(name, lvl)
      return lvl
    }

    for (const name of initializableNames) {
      computeLevel(name)
    }

    const maxLvl = Math.max(...levelMap.values())
    const result: Array<string[]> = []
    for (let i = 0; i <= maxLvl; i++) {
      const group: string[] = []
      for (const [name, lvl] of levelMap) {
        if (lvl === i) group.push(name)
      }
      if (group.length > 0) result.push(group)
    }

    return result
  }

  /**
   * Resolve, then run the initializer for a single service.
   * Adds the name to initializingServices so the "not-initialized" guard
   * in resolve() is bypassed for this service while it is being set up.
   */
  async function initOneService(name: string): Promise<void> {
    initializingServices.add(name)
    try {
      // Resolve the service (runs constructor/factory, populates cache).
      const instance = container.resolve(name)

      const resolver = getRegistration(name)!
      const initFn = (resolver as any)[INITIALIZER] as
        | InitializerFunction<any>
        | undefined

      if (initFn) {
        const replacement = await Promise.resolve(initFn(instance))
        // If the initializer returns a non-null/undefined replacement, update
        // the cache with the new instance.
        if (replacement != null) {
          const lifetime = resolver.lifetime ?? 'TRANSIENT'
          if (lifetime === Lifetime.SINGLETON) {
            rootContainer.cache.set(name, { resolver, value: replacement })
          } else if (lifetime === Lifetime.SCOPED) {
            container.cache.set(name, { resolver, value: replacement })
          }
        }
      }

      initializedServices.add(name)
    } finally {
      initializingServices.delete(name)
    }
  }

  /**
   * Run all services in one level in parallel, honouring the concurrency
   * limit.  Returns per-service results (name, duration, optional error).
   * All services in the level complete (or fail) before this resolves —
   * this is the "wait for in-flight initializers" guarantee.
   */
  async function runLevel(
    services: string[],
    levelIdx: number,
    concurrency: number,
  ): Promise<Array<{ name: string; duration: number; error?: Error }>> {
    const results: Array<{ name: string; duration: number; error?: Error }> =
      []
    if (services.length === 0) return results

    const actualConcurrency =
      concurrency === Infinity
        ? services.length
        : Math.min(concurrency, services.length)

    let taskIndex = 0

    // Spin up `actualConcurrency` workers; each worker picks the next
    // unstarted task from the shared index.  Because JS is single-threaded,
    // the index increment is safe without locking.
    const workers = Array.from({ length: actualConcurrency }, async () => {
      while (true) {
        const idx = taskIndex++
        if (idx >= services.length) break

        const name = services[idx]
        const start = Date.now()
        try {
          await initOneService(name)
          results.push({ name, duration: Date.now() - start })
        } catch (err) {
          results.push({
            name,
            duration: Date.now() - start,
            error: err instanceof Error ? err : new Error(String(err)),
          })
        }
      }
    })

    // Wait for ALL workers to drain — this ensures in-flight initialisers at
    // this level complete before we propagate any error and start rollback.
    await Promise.all(workers)
    return results
  }

  /**
   * Dispose already-initialized services in REVERSE initialization order.
   * Errors from disposers are swallowed so the original error is preserved.
   */
  async function rollback(initOrder: string[]): Promise<void> {
    for (let i = initOrder.length - 1; i >= 0; i--) {
      const name = initOrder[i]
      try {
        const resolver = getRegistration(name)
        if (!resolver) continue

        const lifetime = resolver.lifetime ?? Lifetime.TRANSIENT
        let cacheEntry: CacheEntry | undefined
        let cacheRef: Map<string | symbol, CacheEntry> | undefined

        if (lifetime === Lifetime.SINGLETON) {
          cacheEntry = rootContainer.cache.get(name)
          cacheRef = rootContainer.cache
        } else if (lifetime === Lifetime.SCOPED) {
          cacheEntry = container.cache.get(name)
          cacheRef = container.cache
        }

        if (cacheEntry) {
          const disposable = resolver as DisposableResolver<any>
          if (disposable.dispose) {
            await Promise.resolve(disposable.dispose(cacheEntry.value))
          }
          cacheRef?.delete(name)
        }

        initializedServices.delete(name)
      } catch {
        // Intentionally swallow — rollback errors must not override the
        // original initialization error.
      }
    }
  }

  /**
   * Initialize all registered services that carry an initializer, in
   * dependency order.
   */
  async function initialize(
    opts?: InitializeOptions,
  ): Promise<InitializeResult> {
    // ── Idempotent: already succeeded ──────────────────────────────────────
    if (initPhase === 'ready') return cachedInitResult!

    // ── Terminal failure: cannot retry ─────────────────────────────────────
    if (initPhase === 'failed') {
      throw new AwilixError(
        'Cannot re-initialize: this container previously failed initialization',
      )
    }

    // ── Already in-progress: share the promise ─────────────────────────────
    if (initPhase === 'initializing') return activeInitPromise!

    // ── Build dependency levels BEFORE mutating phase ──────────────────────
    // If buildInitLevels() throws (e.g., cycle) the container stays 'idle'
    // so the caller can fix registrations and retry.
    const levels = buildInitLevels()

    // ── Short-circuit if there are no initialisers ─────────────────────────
    if (levels.length === 0) {
      initPhase = 'ready'
      cachedInitResult = { totalDuration: 0, metrics: {} }
      return cachedInitResult
    }

    // ── Begin initialization ───────────────────────────────────────────────
    initPhase = 'initializing'
    const overallStart = Date.now()
    const metrics: Record<string, ServiceInitMetric> = {}
    const initOrder: string[] = []
    const concurrency = opts?.concurrency ?? Infinity

    activeInitPromise = (async () => {
      let firstError: AwilixInitializationError | null = null

      for (let lvlIdx = 0; lvlIdx < levels.length; lvlIdx++) {
        const levelServices = levels[lvlIdx]
        const levelResults = await runLevel(levelServices, lvlIdx, concurrency)

        for (const r of levelResults) {
          if (!r.error) {
            metrics[r.name] = { duration: r.duration, level: lvlIdx }
            initOrder.push(r.name)
          } else if (!firstError) {
            // Wrap the first error; collect all successful ones for rollback.
            firstError = new AwilixInitializationError(r.name, r.error)
          }
        }

        if (firstError) break
      }

      if (firstError) {
        await rollback(initOrder)
        throw firstError
      }

      return {
        totalDuration: Date.now() - overallStart,
        metrics,
      }
    })()

    try {
      const result = await activeInitPromise
      initPhase = 'ready'
      cachedInitResult = result
      return result
    } catch (err) {
      initPhase = 'failed'
      throw err
    }
  }

  // ─────────────────────────────────────────────────────────────────────────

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
