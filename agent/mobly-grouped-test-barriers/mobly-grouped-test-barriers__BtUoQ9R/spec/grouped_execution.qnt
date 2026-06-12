// GroupedExecution
// Models group lifecycle ordering and barrier synchronization for Mobly's
// grouped test execution feature.
module GroupedExecution {

  // ==================== TYPES ====================

  type GroupPhase =
    | GNotStarted
    | GSetupOk
    | GSetupFailed
    | GTeardownDone

  type GlobalPhase =
    | PGlobalSetup
    | PGroups
    | PGlobalTeardown
    | PDone

  // ==================== CONSTANTS ====================

  pure val G1: str = "g1"
  pure val G2: str = "g2"
  pure val GROUPS: Set[str] = Set(G1, G2)

  pure val PARTS_OF: str -> Set[str] = Map(
    (G1, Set("p0", "p1")),
    (G2, Set("p2"))
  )
  pure val ALL_PARTS: Set[str] = Set("p0", "p1", "p2")

  pure val PART_GROUP: str -> str = Map(
    ("p0", G1), ("p1", G1), ("p2", G2)
  )

  // ==================== STATE VARIABLES ====================

  var globalPhase: GlobalPhase
  var globalSetupOk: bool
  var groupPhase: str -> GroupPhase
  // Track which groups had their setup fail (for witnessing teardown-after-failure)
  var setupFailed: Set[str]
  var barrierArrived: str -> Set[str]
  var barrierReleased: Set[str]
  var testsDone: Set[str]
  var teardownsDone: Set[str]
  var globalTeardownDone: bool

  // ==================== INIT ====================

  action init = all {
    globalPhase' = PGlobalSetup,
    globalSetupOk' = false,
    groupPhase' = GROUPS.mapBy(g => GNotStarted),
    setupFailed' = Set(),
    barrierArrived' = GROUPS.mapBy(g => Set()),
    barrierReleased' = Set(),
    testsDone' = Set(),
    teardownsDone' = Set(),
    globalTeardownDone' = false,
  }

  // ==================== GLOBAL SETUP ====================

  action globalSetupSucceed = all {
    globalPhase == PGlobalSetup,
    globalPhase' = PGroups,
    globalSetupOk' = true,
    groupPhase' = groupPhase,
    setupFailed' = setupFailed,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  // global_setup failure: skip all tests, go straight to global_teardown
  action globalSetupFail = all {
    globalPhase == PGlobalSetup,
    globalPhase' = PGlobalTeardown,
    globalSetupOk' = false,
    groupPhase' = groupPhase,
    setupFailed' = setupFailed,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  // ==================== GROUP SETUP ====================

  action groupSetupSucceed(g: str): bool = all {
    globalPhase == PGroups,
    groupPhase.get(g) == GNotStarted,
    groupPhase' = groupPhase.put(g, GSetupOk),
    setupFailed' = setupFailed,
    globalPhase' = globalPhase,
    globalSetupOk' = globalSetupOk,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  action groupSetupFail(g: str): bool = all {
    globalPhase == PGroups,
    groupPhase.get(g) == GNotStarted,
    groupPhase' = groupPhase.put(g, GSetupFailed),
    setupFailed' = setupFailed.union(Set(g)),
    globalPhase' = globalPhase,
    globalSetupOk' = globalSetupOk,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  // ==================== TEST EXECUTION ====================

  // Participant arrives at synchronization barrier.
  // When all group participants have arrived, the barrier is released.
  action arriveAtBarrier(p: str): bool = all {
    val g = PART_GROUP.get(p)
    all {
      globalPhase == PGroups,
      groupPhase.get(g) == GSetupOk,
      not(testsDone.contains(p)),
      not(barrierArrived.get(g).contains(p)),
      not(barrierReleased.contains(g)),
      val newArrived = barrierArrived.get(g).union(Set(p))
      val allHere = newArrived == PARTS_OF.get(g)
      all {
        barrierArrived' = barrierArrived.put(g, newArrived),
        barrierReleased' = if (allHere) { barrierReleased.union(Set(g)) } else { barrierReleased },
      },
      globalPhase' = globalPhase,
      globalSetupOk' = globalSetupOk,
      groupPhase' = groupPhase,
      setupFailed' = setupFailed,
      testsDone' = testsDone,
      teardownsDone' = teardownsDone,
      globalTeardownDone' = globalTeardownDone,
    }
  }

  // Participant finishes test: only after barrier is released
  // (all group members have arrived at the sync point)
  action finishTest(p: str): bool = all {
    val g = PART_GROUP.get(p)
    all {
      globalPhase == PGroups,
      groupPhase.get(g) == GSetupOk,
      not(testsDone.contains(p)),
      barrierArrived.get(g).contains(p),
      barrierReleased.contains(g),
      testsDone' = testsDone.union(Set(p)),
      globalPhase' = globalPhase,
      globalSetupOk' = globalSetupOk,
      groupPhase' = groupPhase,
      setupFailed' = setupFailed,
      barrierArrived' = barrierArrived,
      barrierReleased' = barrierReleased,
      teardownsDone' = teardownsDone,
      globalTeardownDone' = globalTeardownDone,
    }
  }

  // ==================== GROUP TEARDOWN ====================

  // Teardown runs when all tests done OR setup failed
  action runGroupTeardown(g: str): bool = all {
    globalPhase == PGroups,
    not(teardownsDone.contains(g)),
    or {
      and {
        groupPhase.get(g) == GSetupOk,
        PARTS_OF.get(g).forall(p => testsDone.contains(p)),
      },
      groupPhase.get(g) == GSetupFailed,
    },
    groupPhase' = groupPhase.put(g, GTeardownDone),
    teardownsDone' = teardownsDone.union(Set(g)),
    globalPhase' = globalPhase,
    globalSetupOk' = globalSetupOk,
    setupFailed' = setupFailed,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  action allGroupsDone = all {
    globalPhase == PGroups,
    GROUPS.forall(g => groupPhase.get(g) == GTeardownDone),
    globalPhase' = PGlobalTeardown,
    globalSetupOk' = globalSetupOk,
    groupPhase' = groupPhase,
    setupFailed' = setupFailed,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
    globalTeardownDone' = globalTeardownDone,
  }

  // ==================== GLOBAL TEARDOWN ====================

  action runGlobalTeardown = all {
    globalPhase == PGlobalTeardown,
    not(globalTeardownDone),
    globalTeardownDone' = true,
    globalPhase' = PDone,
    globalSetupOk' = globalSetupOk,
    groupPhase' = groupPhase,
    setupFailed' = setupFailed,
    barrierArrived' = barrierArrived,
    barrierReleased' = barrierReleased,
    testsDone' = testsDone,
    teardownsDone' = teardownsDone,
  }

  // ==================== STEP ====================

  action step = any {
    globalSetupSucceed,
    globalSetupFail,
    groupSetupSucceed(G1),
    groupSetupSucceed(G2),
    groupSetupFail(G1),
    groupSetupFail(G2),
    arriveAtBarrier("p0"),
    arriveAtBarrier("p1"),
    arriveAtBarrier("p2"),
    finishTest("p0"),
    finishTest("p1"),
    finishTest("p2"),
    runGroupTeardown(G1),
    runGroupTeardown(G2),
    allGroupsDone,
    runGlobalTeardown,
  }

  // ==================== INVARIANTS ====================

  // Tests only run in groups where setup succeeded
  val noTestsWithoutSetup: bool =
    ALL_PARTS.forall(p =>
      not(testsDone.contains(p)) or
        groupPhase.get(PART_GROUP.get(p)) == GSetupOk or
        groupPhase.get(PART_GROUP.get(p)) == GTeardownDone
    )

  // If global_setup failed, no tests run
  val noTestsIfGlobalSetupFailed: bool =
    not(not(globalSetupOk) and globalPhase != PGlobalSetup) or testsDone.size() == 0

  // Barrier safety: participant can only finish past barrier when ALL group members arrived
  val barrierSafety: bool =
    GROUPS.forall(g =>
      PARTS_OF.get(g).forall(p =>
        not(testsDone.contains(p) and barrierArrived.get(g).contains(p))
          or barrierReleased.contains(g)
      )
    )

  // Teardown only runs after setup was attempted
  val teardownAfterSetup: bool =
    GROUPS.forall(g =>
      not(teardownsDone.contains(g)) or
        groupPhase.get(g) == GSetupOk or
        groupPhase.get(g) == GSetupFailed or
        groupPhase.get(g) == GTeardownDone
    )

  // Global teardown only runs in the right phase
  val globalTeardownPhaseCorrect: bool =
    not(globalTeardownDone) or globalPhase == PGlobalTeardown or globalPhase == PDone

  val allInvariants: bool = and {
    noTestsWithoutSetup,
    noTestsIfGlobalSetupFailed,
    barrierSafety,
    teardownAfterSetup,
    globalTeardownPhaseCorrect,
  }

  // ==================== WITNESSES ====================

  // Can reach full completion (global teardown done)
  val canFinish: bool = not(globalTeardownDone)

  // Can reach a state where a group's setup failed but its teardown still ran
  // (witnessing teardown-after-failure reachability)
  val canSetupFailButTeardownRuns: bool =
    not(GROUPS.exists(g => setupFailed.contains(g) and teardownsDone.contains(g)))

  // Can reach state where all groups completed successfully
  val canAllGroupsComplete: bool =
    not(GROUPS.forall(g => teardownsDone.contains(g)))
}
