// ContainerInit
// Models async initialization with dependency-level ordering and rollback.
module ContainerInit {

  type ServiceStatus =
    | Pending
    | Inflight
    | Done
    | Failed

  type ContainerStatus =
    | Idle
    | Initializing
    | RollingBack
    | Succeeded
    | FailedState

  type ServiceName = str

  pure val SERVICES: Set[ServiceName] = Set("A", "B", "C")
  pure val SERVICE_LEVEL: ServiceName -> int =
    Map(("A", 0), ("B", 0), ("C", 1))
  pure val MAX_LEVEL: int = 1
  pure val CONCURRENCY: int = 2

  var serviceStatus: ServiceName -> ServiceStatus
  var containerStatus: ContainerStatus
  var initializedOrder: List[ServiceName]
  var failureDetected: bool
  var rollbackIdx: int

  pure def servicesAtLevel(level: int): Set[ServiceName] =
    SERVICES.filter(s => SERVICE_LEVEL.get(s) == level)

  pure def countInflightTotal(ss: ServiceName -> ServiceStatus): int =
    SERVICES.filter(s => ss.get(s) == Inflight).size()

  pure def levelFullyDone(ss: ServiceName -> ServiceStatus, level: int): bool =
    servicesAtLevel(level).forall(s => ss.get(s) == Done)

  pure def levelFullySettled(ss: ServiceName -> ServiceStatus, level: int): bool =
    servicesAtLevel(level).forall(s =>
      ss.get(s) == Done or ss.get(s) == Failed
    )

  pure def countFailedAtLevel(ss: ServiceName -> ServiceStatus, level: int): int =
    servicesAtLevel(level).filter(s => ss.get(s) == Failed).size()

  // A service can start if all lower levels are fully done
  pure def canStart(ss: ServiceName -> ServiceStatus, name: ServiceName): bool =
    val level = SERVICE_LEVEL.get(name)
    if (level == 0) { true } else { levelFullyDone(ss, level - 1) }

  // The level of a service
  pure def levelOf(name: ServiceName): int = SERVICE_LEVEL.get(name)

  // Current inflight level: the level of services currently being initialized
  // (min level of inflight services)
  pure def inflightLevel(ss: ServiceName -> ServiceStatus): int =
    SERVICES.filter(s => ss.get(s) == Inflight)
      .fold(MAX_LEVEL + 1, (acc, s) =>
        if (levelOf(s) < acc) { levelOf(s) } else { acc }
      )

  // Count inflight at a specific level
  pure def countInflightAtLevel(ss: ServiceName -> ServiceStatus, level: int): int =
    servicesAtLevel(level).filter(s => ss.get(s) == Inflight).size()

  // ALL services done
  pure def allServicesDone(ss: ServiceName -> ServiceStatus): bool =
    SERVICES.forall(s => ss.get(s) == Done)

  // =====================================================
  // INVARIANTS
  // =====================================================

  // Level ordering: no service at level N starts until all level N-1 services are Done
  val levelOrderingInv: bool =
    SERVICES.forall(s => {
      val level = SERVICE_LEVEL.get(s)
      val sStatus = serviceStatus.get(s)
      if (level == 0) {
        true
      } else {
        if (sStatus == Inflight or sStatus == Done) {
          levelFullyDone(serviceStatus, level - 1)
        } else {
          true
        }
      }
    })

  // Once Succeeded, all services must be Done
  val idempotentSuccessInv: bool =
    containerStatus == Succeeded implies
      SERVICES.forall(s => serviceStatus.get(s) == Done)

  // On FailedState, rollback must be complete
  val rollbackCompleteInv: bool =
    containerStatus == FailedState implies rollbackIdx == -1

  // No inflight services when in terminal or Idle states
  val inflightOnlyDuringInitInv: bool =
    (containerStatus == Succeeded or containerStatus == FailedState or containerStatus == Idle) implies
      SERVICES.forall(s => serviceStatus.get(s) != Inflight)

  val allInvariants: bool =
    and {
      levelOrderingInv,
      idempotentSuccessInv,
      rollbackCompleteInv,
      inflightOnlyDuringInitInv,
    }

  // Witnesses (negated reachability)
  val canSucceed: bool = not(containerStatus == Succeeded)
  val canFail: bool = not(containerStatus == FailedState)
  val canInitC: bool = not(serviceStatus.get("C") == Done or serviceStatus.get("C") == Inflight)

  // =====================================================
  // ACTIONS
  // =====================================================

  action init = all {
    serviceStatus'  = SERVICES.mapBy(_ => Pending),
    containerStatus' = Idle,
    initializedOrder' = List(),
    failureDetected' = false,
    rollbackIdx'    = -1,
  }

  action startInitialize = all {
    containerStatus == Idle,
    containerStatus' = Initializing,
    serviceStatus'  = serviceStatus,
    initializedOrder' = initializedOrder,
    failureDetected' = failureDetected,
    rollbackIdx'    = rollbackIdx,
  }

  action startService(name: ServiceName): bool = all {
    containerStatus == Initializing,
    not(failureDetected),
    serviceStatus.get(name) == Pending,
    canStart(serviceStatus, name),
    // concurrency: limit total inflight (or per-level if desired)
    countInflightTotal(serviceStatus) < CONCURRENCY,
    serviceStatus'  = serviceStatus.put(name, Inflight),
    containerStatus' = containerStatus,
    initializedOrder' = initializedOrder,
    failureDetected' = failureDetected,
    rollbackIdx'    = rollbackIdx,
  }

  action completeService(name: ServiceName): bool = all {
    containerStatus == Initializing,
    not(failureDetected),
    serviceStatus.get(name) == Inflight,
    val newStatus = serviceStatus.put(name, Done)
    val newOrder = initializedOrder.append(name)
    val lvl = SERVICE_LEVEL.get(name)
    val settled = levelFullySettled(newStatus, lvl)
    val hasFail = countFailedAtLevel(newStatus, lvl) > 0
    val allDone = allServicesDone(newStatus)
    if (allDone) {
      all {
        serviceStatus'   = newStatus,
        initializedOrder' = newOrder,
        containerStatus' = Succeeded,
        failureDetected' = failureDetected,
        rollbackIdx'     = rollbackIdx,
      }
    } else if (settled and hasFail) {
      all {
        serviceStatus'   = newStatus,
        initializedOrder' = newOrder,
        containerStatus' = RollingBack,
        failureDetected' = failureDetected,
        rollbackIdx'     = newOrder.length() - 1,
      }
    } else {
      all {
        serviceStatus'   = newStatus,
        initializedOrder' = newOrder,
        containerStatus' = containerStatus,
        failureDetected' = failureDetected,
        rollbackIdx'     = rollbackIdx,
      }
    }
  }

  action failService(name: ServiceName): bool = all {
    containerStatus == Initializing,
    serviceStatus.get(name) == Inflight,
    val newStatus = serviceStatus.put(name, Failed)
    val lvl = SERVICE_LEVEL.get(name)
    val stillInflight = countInflightAtLevel(newStatus, lvl) > 0
    if (stillInflight) {
      all {
        serviceStatus'    = newStatus,
        failureDetected'  = true,
        containerStatus'  = containerStatus,
        initializedOrder' = initializedOrder,
        rollbackIdx'      = rollbackIdx,
      }
    } else {
      all {
        serviceStatus'    = newStatus,
        failureDetected'  = true,
        containerStatus'  = RollingBack,
        initializedOrder' = initializedOrder,
        rollbackIdx'      = initializedOrder.length() - 1,
      }
    }
  }

  action completeInflightAfterFailure(name: ServiceName): bool = all {
    containerStatus == Initializing,
    failureDetected,
    serviceStatus.get(name) == Inflight,
    val newStatus = serviceStatus.put(name, Done)
    val newOrder = initializedOrder.append(name)
    val lvl = SERVICE_LEVEL.get(name)
    val stillInflight = countInflightAtLevel(newStatus, lvl) > 0
    if (stillInflight) {
      all {
        serviceStatus'    = newStatus,
        initializedOrder' = newOrder,
        containerStatus'  = containerStatus,
        failureDetected'  = failureDetected,
        rollbackIdx'      = rollbackIdx,
      }
    } else {
      all {
        serviceStatus'    = newStatus,
        initializedOrder' = newOrder,
        containerStatus'  = RollingBack,
        failureDetected'  = failureDetected,
        rollbackIdx'      = newOrder.length() - 1,
      }
    }
  }

  action rollbackOne = all {
    containerStatus == RollingBack,
    rollbackIdx >= 0,
    val disposeIdx = rollbackIdx
    val nextIdx = rollbackIdx - 1
    val name = initializedOrder.nth(disposeIdx)
    all {
      serviceStatus'    = serviceStatus.put(name, Pending),
      rollbackIdx'      = nextIdx,
      containerStatus'  = if (nextIdx < 0) { FailedState } else { RollingBack },
      initializedOrder' = initializedOrder,
      failureDetected'  = failureDetected,
    }
  }

  action rollbackEmpty = all {
    containerStatus == RollingBack,
    rollbackIdx < 0,
    containerStatus'  = FailedState,
    rollbackIdx'      = rollbackIdx,
    serviceStatus'    = serviceStatus,
    initializedOrder' = initializedOrder,
    failureDetected'  = failureDetected,
  }

  action initializeIdempotent = all {
    containerStatus == Succeeded,
    containerStatus'  = containerStatus,
    serviceStatus'    = serviceStatus,
    initializedOrder' = initializedOrder,
    failureDetected'  = failureDetected,
    rollbackIdx'      = rollbackIdx,
  }

  action step = {
    nondet svc = SERVICES.oneOf()
    any {
      startInitialize,
      startService(svc),
      completeService(svc),
      failService(svc),
      completeInflightAfterFailure(svc),
      rollbackOne,
      rollbackEmpty,
      initializeIdempotent,
    }
  }
}
