// GroupedExecution
// Models the execution ordering and teardown guarantees for grouped test execution.
module GroupedExecution {

  type Group = str
  type Participant = int

  type GroupPhase =
    | GNotStarted
    | GSetupFailed
    | GTestsRunning
    | GTeardownRunning
    | GDone

  type RunPhase =
    | GlobalSetup
    | GroupsRunning
    | GlobalTeardown
    | RunDone

  type TestResult =
    | TRPending
    | TRPass
    | TRFail

  pure val GROUPS: Set[Group] = Set("g1", "g2")
  pure val N_PARTICIPANTS: int = 2
  pure val PARTICIPANTS: Set[Participant] = Set(0, 1)

  var runPhase: RunPhase
  var globalSetupOk: bool
  var globalTeardownRan: bool
  var groupPhases: Group -> GroupPhase
  var groupSetupOk: Group -> bool
  var testResults: Group -> (Participant -> TestResult)
  var testsCompleted: Group -> int
  var groupTeardownRan: Group -> bool
  var barrierArrivals: Group -> int
  var barrierCompleted: Group -> bool

  pure def allGroupsDone(phases: Group -> GroupPhase): bool =
    GROUPS.forall(g => phases.get(g) == GDone)

  val globalTeardownRunsIfDone: bool =
    runPhase == RunDone implies globalTeardownRan

  val groupTeardownAlwaysRuns: bool =
    GROUPS.forall(g =>
      groupPhases.get(g) == GDone implies groupTeardownRan.get(g)
    )

  val noTestsWhenGlobalSetupFails: bool =
    not(globalSetupOk) implies
      GROUPS.forall(g => testsCompleted.get(g) == 0)

  val noTestsWhenGroupSetupFails: bool =
    GROUPS.forall(g =>
      groupPhases.get(g) == GSetupFailed implies testsCompleted.get(g) == 0
    )

  val barrierCompletionSafe: bool =
    GROUPS.forall(g =>
      barrierCompleted.get(g) implies barrierArrivals.get(g) == N_PARTICIPANTS
    )

  val allInvariants: bool = and {
    globalTeardownRunsIfDone,
    groupTeardownAlwaysRuns,
    noTestsWhenGlobalSetupFails,
    noTestsWhenGroupSetupFails,
    barrierCompletionSafe,
  }

  val canReachGlobalTeardown: bool = not(globalTeardownRan)

  val canReachTeardownAfterTestFail: bool =
    not(
      GROUPS.exists(g =>
        groupTeardownRan.get(g) and
        PARTICIPANTS.exists(p => testResults.get(g).get(p) == TRFail)
      )
    )

  val canReachTeardownAfterGroupSetupFail: bool =
    not(
      GROUPS.exists(g =>
        groupPhases.get(g) == GDone and not(groupSetupOk.get(g))
      )
    )

  val canBarrierComplete: bool =
    not(GROUPS.exists(g => barrierCompleted.get(g)))

  action init = all {
    runPhase' = GlobalSetup,
    globalSetupOk' = false,
    globalTeardownRan' = false,
    groupPhases' = GROUPS.mapBy(g => GNotStarted),
    groupSetupOk' = GROUPS.mapBy(g => false),
    testResults' = GROUPS.mapBy(g => PARTICIPANTS.mapBy(p => TRPending)),
    testsCompleted' = GROUPS.mapBy(g => 0),
    groupTeardownRan' = GROUPS.mapBy(g => false),
    barrierArrivals' = GROUPS.mapBy(g => 0),
    barrierCompleted' = GROUPS.mapBy(g => false),
  }

  action doGlobalSetupPass = all {
    runPhase == GlobalSetup,
    runPhase' = GroupsRunning,
    globalSetupOk' = true,
    globalTeardownRan' = globalTeardownRan,
    groupPhases' = groupPhases,
    groupSetupOk' = groupSetupOk,
    testResults' = testResults,
    testsCompleted' = testsCompleted,
    groupTeardownRan' = groupTeardownRan,
    barrierArrivals' = barrierArrivals,
    barrierCompleted' = barrierCompleted,
  }

  action doGlobalSetupFail = all {
    runPhase == GlobalSetup,
    runPhase' = GlobalTeardown,
    globalSetupOk' = false,
    globalTeardownRan' = globalTeardownRan,
    groupPhases' = groupPhases,
    groupSetupOk' = groupSetupOk,
    testResults' = testResults,
    testsCompleted' = testsCompleted,
    groupTeardownRan' = groupTeardownRan,
    barrierArrivals' = barrierArrivals,
    barrierCompleted' = barrierCompleted,
  }

  action doGroupSetupPass(g: Group): bool = all {
    runPhase == GroupsRunning,
    groupPhases.get(g) == GNotStarted,
    runPhase' = runPhase,
    globalSetupOk' = globalSetupOk,
    globalTeardownRan' = globalTeardownRan,
    groupPhases' = groupPhases.put(g, GTestsRunning),
    groupSetupOk' = groupSetupOk.put(g, true),
    testResults' = testResults,
    testsCompleted' = testsCompleted,
    groupTeardownRan' = groupTeardownRan,
    barrierArrivals' = barrierArrivals,
    barrierCompleted' = barrierCompleted,
  }

  action doGroupSetupFail(g: Group): bool = all {
    runPhase == GroupsRunning,
    groupPhases.get(g) == GNotStarted,
    runPhase' = runPhase,
    globalSetupOk' = globalSetupOk,
    globalTeardownRan' = globalTeardownRan,
    groupPhases' = groupPhases.put(g, GTeardownRunning),
    groupSetupOk' = groupSetupOk.put(g, false),
    testResults' = testResults,
    testsCompleted' = testsCompleted.put(g, 0),
    groupTeardownRan' = groupTeardownRan,
    barrierArrivals' = barrierArrivals,
    barrierCompleted' = barrierCompleted,
  }

  action doRunTestPass(g: Group, p: Participant): bool = all {
    runPhase == GroupsRunning,
    groupPhases.get(g) == GTestsRunning,
    testResults.get(g).get(p) == TRPending,
    val newParticipantResults = testResults.get(g).put(p, TRPass)
    val newCompleted = testsCompleted.get(g) + 1
    all {
      runPhase' = runPhase,
      globalSetupOk' = globalSetupOk,
      globalTeardownRan' = globalTeardownRan,
      groupSetupOk' = groupSetupOk,
      testResults' = testResults.put(g, newParticipantResults),
      testsCompleted' = testsCompleted.put(g, newCompleted),
      groupPhases' = if (newCompleted == N_PARTICIPANTS)
                       groupPhases.put(g, GTeardownRunning)
                     else groupPhases,
      groupTeardownRan' = groupTeardownRan,
      barrierArrivals' = barrierArrivals,
      barrierCompleted' = barrierCompleted,
    }
  }

  action doRunTestFail(g: Group, p: Participant): bool = all {
    runPhase == GroupsRunning,
    groupPhases.get(g) == GTestsRunning,
    testResults.get(g).get(p) == TRPending,
    val newParticipantResults = testResults.get(g).put(p, TRFail)
    val newCompleted = testsCompleted.get(g) + 1
    all {
      runPhase' = runPhase,
      globalSetupOk' = globalSetupOk,
      globalTeardownRan' = globalTeardownRan,
      groupSetupOk' = groupSetupOk,
      testResults' = testResults.put(g, newParticipantResults),
      testsCompleted' = testsCompleted.put(g, newCompleted),
      groupPhases' = if (newCompleted == N_PARTICIPANTS)
                       groupPhases.put(g, GTeardownRunning)
                     else groupPhases,
      groupTeardownRan' = groupTeardownRan,
      barrierArrivals' = barrierArrivals,
      barrierCompleted' = barrierCompleted,
    }
  }

  action doGroupTeardown(g: Group): bool = all {
    groupPhases.get(g) == GTeardownRunning,
    val newPhases = groupPhases.put(g, GDone)
    all {
      groupPhases' = newPhases,
      groupTeardownRan' = groupTeardownRan.put(g, true),
      runPhase' = if (allGroupsDone(newPhases)) GlobalTeardown else runPhase,
      globalSetupOk' = globalSetupOk,
      globalTeardownRan' = globalTeardownRan,
      groupSetupOk' = groupSetupOk,
      testResults' = testResults,
      testsCompleted' = testsCompleted,
      barrierArrivals' = barrierArrivals,
      barrierCompleted' = barrierCompleted,
    }
  }

  action doGlobalTeardown = all {
    runPhase == GlobalTeardown,
    runPhase' = RunDone,
    globalTeardownRan' = true,
    globalSetupOk' = globalSetupOk,
    groupPhases' = groupPhases,
    groupSetupOk' = groupSetupOk,
    testResults' = testResults,
    testsCompleted' = testsCompleted,
    groupTeardownRan' = groupTeardownRan,
    barrierArrivals' = barrierArrivals,
    barrierCompleted' = barrierCompleted,
  }

  action doBarrierArrive(g: Group, p: Participant): bool = all {
    runPhase == GroupsRunning,
    groupPhases.get(g) == GTestsRunning,
    testResults.get(g).get(p) == TRPending,
    barrierArrivals.get(g) < N_PARTICIPANTS,
    val arrivals = barrierArrivals.get(g) + 1
    all {
      barrierArrivals' = barrierArrivals.put(g, arrivals),
      barrierCompleted' = barrierCompleted.put(g, arrivals == N_PARTICIPANTS),
      runPhase' = runPhase,
      globalSetupOk' = globalSetupOk,
      globalTeardownRan' = globalTeardownRan,
      groupPhases' = groupPhases,
      groupSetupOk' = groupSetupOk,
      testResults' = testResults,
      testsCompleted' = testsCompleted,
      groupTeardownRan' = groupTeardownRan,
    }
  }

  action step = {
    nondet g = GROUPS.oneOf()
    nondet p = PARTICIPANTS.oneOf()
    any {
      doGlobalSetupPass,
      doGlobalSetupFail,
      doGroupSetupPass(g),
      doGroupSetupFail(g),
      doRunTestPass(g, p),
      doRunTestFail(g, p),
      doGroupTeardown(g),
      doGlobalTeardown,
      doBarrierArrive(g, p),
    }
  }
}
