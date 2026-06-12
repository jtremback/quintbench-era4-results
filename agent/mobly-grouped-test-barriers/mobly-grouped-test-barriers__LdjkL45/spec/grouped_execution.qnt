// GroupedExecution
// Models the lifecycle and synchronization of grouped test execution in Mobly.
module grouped_execution {

  type Group = str

  type ExecPhase =
    | PhaseGlobalSetup
    | PhaseGroups
    | PhaseGlobalTeardown
    | PhaseDone

  type GroupLifecycle =
    | GroupPending
    | GroupSetupFailed
    | GroupTestsRunning
    | GroupTeardownRunning
    | GroupDone

  pure val GROUPS: Set[Group] = Set("group1", "group2")

  var phase: ExecPhase
  var globalSetupOk: bool
  var globalSetupRan: bool
  var globalTeardownRan: bool
  var groupLifecycles: Group -> GroupLifecycle
  // setupStarted: groups for which group_setup was actually invoked
  var setupStarted: Set[Group]
  var teardownStarted: Set[Group]
  var testsRanByGroup: Set[Group]

  pure def allGroupsDoneOrPending(gl: Group -> GroupLifecycle, setupStarted: Set[Group]): bool =
    GROUPS.forall(g =>
      if (setupStarted.contains(g)) gl.get(g) == GroupDone
      else true
    )

  val allInvariants: bool = and {
    // I1: global_teardown always runs if global_setup ran (after all groups done)
    not(phase == PhaseDone and globalSetupRan and not(globalTeardownRan)),

    // I2: If global_setup fails, no tests run
    not(not(globalSetupOk) and testsRanByGroup.size() > 0),

    // I3: group_teardown must have started for every group whose setup started and is now Done
    GROUPS.forall(g =>
      if (setupStarted.contains(g) and groupLifecycles.get(g) == GroupDone)
        teardownStarted.contains(g)
      else
        true
    ),

    // I4: Tests only run if group_setup succeeded (group not SetupFailed)
    GROUPS.forall(g =>
      if (testsRanByGroup.contains(g))
        groupLifecycles.get(g) != GroupSetupFailed
      else
        true
    ),

    // I5: global_teardown runs only after all started groups are done
    not(globalTeardownRan and
      not(allGroupsDoneOrPending(groupLifecycles, setupStarted))),

    // I6: group_teardown runs even if tests failed (if setup started, teardown started)
    GROUPS.forall(g =>
      if (setupStarted.contains(g) and groupLifecycles.get(g) == GroupDone)
        teardownStarted.contains(g)
      else
        true
    ),
  }

  // Witnesses
  val canFinishWithTeardown: bool = not(
    phase == PhaseDone and globalTeardownRan and globalSetupRan
  )

  val canSkipTestsDueToSetupFailure: bool = not(
    GROUPS.exists(g =>
      setupStarted.contains(g) and
      groupLifecycles.get(g) == GroupDone and
      not(testsRanByGroup.contains(g)) and
      teardownStarted.contains(g)
    )
  )

  action init: bool = all {
    phase' = PhaseGlobalSetup,
    globalSetupOk' = false,
    globalSetupRan' = false,
    globalTeardownRan' = false,
    groupLifecycles' = GROUPS.mapBy(g => GroupPending),
    setupStarted' = Set(),
    teardownStarted' = Set(),
    testsRanByGroup' = Set(),
  }

  action runGlobalSetup(success: bool): bool = all {
    phase == PhaseGlobalSetup,
    phase' = PhaseGroups,
    globalSetupOk' = success,
    globalSetupRan' = true,
    globalTeardownRan' = globalTeardownRan,
    groupLifecycles' = groupLifecycles,
    setupStarted' = setupStarted,
    teardownStarted' = teardownStarted,
    testsRanByGroup' = testsRanByGroup,
  }

  action runGroupSetup(g: Group, success: bool): bool = all {
    phase == PhaseGroups,
    globalSetupOk,
    groupLifecycles.get(g) == GroupPending,
    groupLifecycles' = if (success)
      groupLifecycles.put(g, GroupTestsRunning)
    else
      groupLifecycles.put(g, GroupSetupFailed),
    setupStarted' = setupStarted.union(Set(g)),
    teardownStarted' = if (not(success))
      teardownStarted.union(Set(g))
    else
      teardownStarted,
    phase' = phase,
    globalSetupOk' = globalSetupOk,
    globalSetupRan' = globalSetupRan,
    globalTeardownRan' = globalTeardownRan,
    testsRanByGroup' = testsRanByGroup,
  }

  action runGroupTests(g: Group): bool = all {
    phase == PhaseGroups,
    groupLifecycles.get(g) == GroupTestsRunning,
    groupLifecycles' = groupLifecycles.put(g, GroupTeardownRunning),
    testsRanByGroup' = testsRanByGroup.union(Set(g)),
    teardownStarted' = teardownStarted.union(Set(g)),
    phase' = phase,
    globalSetupOk' = globalSetupOk,
    globalSetupRan' = globalSetupRan,
    globalTeardownRan' = globalTeardownRan,
    setupStarted' = setupStarted,
  }

  action runGroupTeardown(g: Group): bool = all {
    phase == PhaseGroups,
    teardownStarted.contains(g),
    groupLifecycles.get(g) == GroupTeardownRunning or
      groupLifecycles.get(g) == GroupSetupFailed,
    val newGL = groupLifecycles.put(g, GroupDone)
    val allDone = setupStarted.forall(gg =>
      if (gg == g) true else newGL.get(gg) == GroupDone
    )
    all {
      groupLifecycles' = newGL,
      phase' = if (allDone) PhaseGlobalTeardown else phase,
      globalSetupOk' = globalSetupOk,
      globalSetupRan' = globalSetupRan,
      globalTeardownRan' = globalTeardownRan,
      teardownStarted' = teardownStarted,
      testsRanByGroup' = testsRanByGroup,
      setupStarted' = setupStarted,
    }
  }

  action runGlobalTeardown: bool = all {
    phase == PhaseGlobalTeardown,
    phase' = PhaseDone,
    globalTeardownRan' = true,
    globalSetupOk' = globalSetupOk,
    globalSetupRan' = globalSetupRan,
    groupLifecycles' = groupLifecycles,
    setupStarted' = setupStarted,
    teardownStarted' = teardownStarted,
    testsRanByGroup' = testsRanByGroup,
  }

  // When global_setup fails, skip all group work: keep groups pending, move to global_teardown
  action skipGroupsDueToGlobalFailure: bool = all {
    phase == PhaseGroups,
    not(globalSetupOk),
    // No group_setup ran, so setupStarted is empty; just move to teardown
    phase' = PhaseGlobalTeardown,
    globalSetupOk' = globalSetupOk,
    globalSetupRan' = globalSetupRan,
    globalTeardownRan' = globalTeardownRan,
    groupLifecycles' = groupLifecycles,
    setupStarted' = setupStarted,
    teardownStarted' = teardownStarted,
    testsRanByGroup' = testsRanByGroup,
  }

  action step = {
    nondet g = GROUPS.oneOf()
    nondet success = Set(true, false).oneOf()
    any {
      runGlobalSetup(success),
      runGroupSetup(g, success),
      runGroupTests(g),
      runGroupTeardown(g),
      runGlobalTeardown,
      skipGroupsDueToGlobalFailure,
    }
  }
}
