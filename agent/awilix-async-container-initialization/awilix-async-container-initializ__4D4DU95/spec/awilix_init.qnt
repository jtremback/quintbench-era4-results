// AwilixInit
// Models the async initialization state machine with level-based ordering and rollback.
module AwilixInit {

  type SvcStatus =
    | Pending
    | Running
    | Done
    | InitFailed
    | Disposed

  type Phase =
    | Idle
    | Initializing
    | Ready
    | RollingBack
    | Failed

  pure val SERVICES: Set[str] = Set("db", "cache", "service")

  pure val SERVICE_LEVEL: str -> int =
    Map(("db", 0), ("cache", 0), ("service", 1))

  pure val MAX_LEVEL: int = 1

  pure def servicesAtLevel(lvl: int): Set[str] =
    SERVICES.filter(s => SERVICE_LEVEL.get(s) == lvl)

  pure def levelDone(st: str -> SvcStatus, lvl: int): bool =
    servicesAtLevel(lvl).forall(s =>
      st.get(s) == Done or st.get(s) == InitFailed
    )

  pure def levelHasFailed(st: str -> SvcStatus, lvl: int): bool =
    servicesAtLevel(lvl).exists(s => st.get(s) == InitFailed)

  var phase: Phase
  var status: str -> SvcStatus
  var level: int
  var hasError: bool

  // Level ordering: services at higher levels must remain Pending until we reach their level
  val levelOrderingInv: bool =
    SERVICES.forall(s =>
      SERVICE_LEVEL.get(s) > level implies status.get(s) == Pending
    )

  // Rollback / Failed only happens when there is an error
  val rollbackRequiresErrorInv: bool =
    (phase == RollingBack or phase == Failed) implies hasError

  // No new services may start Running once we are rolling back
  val noRunningDuringRollbackInv: bool =
    phase == RollingBack implies
      SERVICES.forall(s => status.get(s) != Running)

  val allInvariants: bool =
    levelOrderingInv and
    rollbackRequiresErrorInv and
    noRunningDuringRollbackInv

  // Witnesses: VIOLATED = good (scenario reachable)
  val canReachReady: bool = not(phase == Ready)
  val canReachFailed: bool = not(phase == Failed and hasError)

  action init: bool = all {
    phase' = Idle,
    status' = SERVICES.mapBy(s => Pending),
    level' = 0,
    hasError' = false,
  }

  action startInitializing: bool = all {
    phase == Idle,
    phase' = Initializing,
    status' = status,
    level' = level,
    hasError' = hasError,
  }

  action startService(name: str): bool = all {
    phase == Initializing,
    SERVICES.contains(name),
    status.get(name) == Pending,
    SERVICE_LEVEL.get(name) == level,
    phase' = phase,
    status' = status.put(name, Running),
    level' = level,
    hasError' = hasError,
  }

  action completeService(name: str): bool = all {
    phase == Initializing,
    SERVICES.contains(name),
    status.get(name) == Running,
    phase' = phase,
    status' = status.put(name, Done),
    level' = level,
    hasError' = hasError,
  }

  action failService(name: str): bool = all {
    phase == Initializing,
    SERVICES.contains(name),
    status.get(name) == Running,
    phase' = phase,
    status' = status.put(name, InitFailed),
    level' = level,
    hasError' = true,
  }

  action advanceLevel: bool = all {
    phase == Initializing,
    level < MAX_LEVEL,
    levelDone(status, level),
    not(levelHasFailed(status, level)),
    phase' = phase,
    status' = status,
    level' = level + 1,
    hasError' = hasError,
  }

  action completeInit: bool = all {
    phase == Initializing,
    level == MAX_LEVEL,
    levelDone(status, level),
    not(levelHasFailed(status, level)),
    phase' = Ready,
    status' = status,
    level' = level,
    hasError' = hasError,
  }

  action startRollback: bool = all {
    phase == Initializing,
    levelDone(status, level),
    levelHasFailed(status, level),
    phase' = RollingBack,
    status' = status,
    level' = level,
    hasError' = true,
  }

  action disposeService(name: str): bool = all {
    phase == RollingBack,
    SERVICES.contains(name),
    status.get(name) == Done,
    phase' = phase,
    status' = status.put(name, Disposed),
    level' = level,
    hasError' = hasError,
  }

  action completeRollback: bool = all {
    phase == RollingBack,
    SERVICES.forall(s => status.get(s) != Done),
    phase' = Failed,
    status' = status,
    level' = level,
    hasError' = hasError,
  }

  action step: bool = {
    nondet name = SERVICES.oneOf()
    any {
      startInitializing,
      startService(name),
      completeService(name),
      failService(name),
      advanceLevel,
      completeInit,
      startRollback,
      disposeService(name),
      completeRollback,
    }
  }
}
