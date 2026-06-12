// Quint spec for asynchronous container initialization with dependency-aware ordering.
module ContainerInit {

  type SvcStatus =
    | Pending
    | Initializing
    | Done
    | Failed

  type CtStatus =
    | Idle
    | Running
    | Rollback
    | Success

  pure val SERVICES: Set[str] = Set("a", "b", "c")

  pure def svcLevel(s: str): int = if (s == "a") 0 else 1

  pure def servicesAtLevel(lvl: int): Set[str] =
    SERVICES.filter(s => svcLevel(s) == lvl)

  pure def allDoneAtLevel(lvl: int, st: str -> SvcStatus): bool =
    servicesAtLevel(lvl).forall(s => st.get(s) == Done)

  // Can a service start? Level-0 always OK; level-1+ needs prev level Done.
  pure def canStart(s: str, st: str -> SvcStatus): bool =
    val lvl = svcLevel(s)
    (lvl == 0) or allDoneAtLevel(lvl - 1, st)

  // Next service to dispose: last in initOrder not yet disposed
  pure def nextToDispose(io: List[str], dd: List[str]): str =
    io.nth(io.length() - 1 - dd.length())

  var ctStatus: CtStatus
  var svcSt: str -> SvcStatus
  var initOrder: List[str]
  var dispOrder: List[str]
  var failedSvc: str

  // Level ordering: no level-1 service is Initializing unless level-0 is Done
  val levelOrderInv: bool =
    SERVICES.forall(s =>
      (svcLevel(s) == 0) or
      (svcSt.get(s) != Initializing) or
      allDoneAtLevel(svcLevel(s) - 1, svcSt)
    )

  // Rollback order: disposed services are in reverse initialization order
  val rollbackOrderInv: bool =
    dispOrder.length() <= initOrder.length() and
    dispOrder.indices().forall(i =>
      dispOrder.nth(i) == initOrder.nth(initOrder.length() - 1 - i)
    )

  // Original error preserved: Rollback state always has a recorded failure
  val originalErrorInv: bool =
    not(ctStatus == Rollback) or (failedSvc != "")

  val allInvs: bool = levelOrderInv and rollbackOrderInv and originalErrorInv

  // Witnesses (VIOLATED = reachable = GOOD)
  val witnessSuccess: bool = not(ctStatus == Success)
  val witnessRollbackHappens: bool =
    not(ctStatus == Rollback and dispOrder.length() > 0)

  action init = all {
    ctStatus' = Idle,
    svcSt' = SERVICES.mapBy(s => Pending),
    initOrder' = List(),
    dispOrder' = List(),
    failedSvc' = "",
  }

  action beginInit = all {
    ctStatus == Idle,
    ctStatus' = Running,
    svcSt' = svcSt,
    initOrder' = initOrder,
    dispOrder' = dispOrder,
    failedSvc' = failedSvc,
  }

  action startSvc(s: str): bool = all {
    ctStatus == Running,
    svcSt.get(s) == Pending,
    failedSvc == "",
    canStart(s, svcSt),
    svcSt' = svcSt.put(s, Initializing),
    ctStatus' = ctStatus,
    initOrder' = initOrder,
    dispOrder' = dispOrder,
    failedSvc' = failedSvc,
  }

  action svcSucceeds(s: str): bool = all {
    ctStatus == Running,
    svcSt.get(s) == Initializing,
    svcSt' = svcSt.put(s, Done),
    initOrder' = initOrder.append(s),
    ctStatus' = ctStatus,
    dispOrder' = dispOrder,
    failedSvc' = failedSvc,
  }

  action svcFails(s: str): bool = all {
    ctStatus == Running,
    svcSt.get(s) == Initializing,
    svcSt' = svcSt.put(s, Failed),
    failedSvc' = if (failedSvc == "") s else failedSvc,
    ctStatus' = ctStatus,
    initOrder' = initOrder,
    dispOrder' = dispOrder,
  }

  action startRollback = all {
    ctStatus == Running,
    failedSvc != "",
    SERVICES.forall(s => svcSt.get(s) != Initializing),
    ctStatus' = Rollback,
    svcSt' = svcSt,
    initOrder' = initOrder,
    dispOrder' = dispOrder,
    failedSvc' = failedSvc,
  }

  action disposeNext = all {
    ctStatus == Rollback,
    dispOrder.length() < initOrder.length(),
    dispOrder' = dispOrder.append(nextToDispose(initOrder, dispOrder)),
    ctStatus' = ctStatus,
    svcSt' = svcSt,
    initOrder' = initOrder,
    failedSvc' = failedSvc,
  }

  action finishSuccess = all {
    ctStatus == Running,
    SERVICES.forall(s => svcSt.get(s) == Done),
    ctStatus' = Success,
    svcSt' = svcSt,
    initOrder' = initOrder,
    dispOrder' = dispOrder,
    failedSvc' = failedSvc,
  }

  action step = any {
    beginInit,
    nondet s = SERVICES.oneOf()
    any {
      startSvc(s),
      svcSucceeds(s),
      svcFails(s),
    },
    startRollback,
    disposeNext,
    finishSuccess,
  }
}
