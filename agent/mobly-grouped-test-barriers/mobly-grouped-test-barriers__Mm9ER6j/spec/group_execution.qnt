// GroupExecution
// Models lifecycle ordering and failure-safety of grouped test execution.
module group_execution {

  type RunPhase =
    | Init
    | GlobalSetup
    | Groups
    | GlobalTeardown
    | Done

  type GroupPhase =
    | Pending
    | InSetup
    | SetupOk
    | SetupFailed
    | InTests
    | InTeardown
    | Complete

  pure val GROUPS: Set[str] = Set("g1", "g2")
  pure val PARTS_G1: Set[str] = Set("p1", "p2")
  pure val PARTS_G2: Set[str] = Set("p3", "p4")

  pure def participantsOf(g: str): Set[str] =
    if (g == "g1") PARTS_G1
    else PARTS_G2

  var run_phase: RunPhase
  var global_setup_ok: bool
  var global_teardown_ran: bool
  var group_phase: str -> GroupPhase
  var group_setup_ok: str -> bool
  var group_teardowns_ran: Set[str]
  var tests_ran: str -> Set[str]

  // INVARIANTS

  val global_teardown_before_done: bool =
    run_phase == Done implies global_teardown_ran

  val group_teardown_always_runs: bool =
    GROUPS.forall(g =>
      group_phase.get(g) == Complete implies group_teardowns_ran.contains(g)
    )

  val no_tests_if_global_setup_failed: bool =
    (not(global_setup_ok)) implies
      GROUPS.forall(g => tests_ran.get(g).size() == 0)

  val no_tests_if_group_setup_failed: bool =
    GROUPS.forall(g =>
      (not(group_setup_ok.get(g))) implies tests_ran.get(g).size() == 0
    )

  val allSafe: bool =
    global_teardown_before_done and
    group_teardown_always_runs and
    no_tests_if_global_setup_failed and
    no_tests_if_group_setup_failed

  // WITNESSES

  val canReachDone: bool = not(run_phase == Done)
  val canRunTests: bool = not(tests_ran.get("g1").size() > 0)
  val canReachGlobalTeardownAfterFailure: bool =
    not(not(global_setup_ok) and global_teardown_ran)

  // ACTIONS

  action init = all {
    run_phase' = Init,
    global_setup_ok' = false,
    global_teardown_ran' = false,
    group_phase' = GROUPS.mapBy(g => Pending),
    group_setup_ok' = GROUPS.mapBy(g => false),
    group_teardowns_ran' = Set(),
    tests_ran' = GROUPS.mapBy(g => Set()),
  }

  action start_global_setup: bool = all {
    run_phase == Init,
    run_phase' = GlobalSetup,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase,
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action global_setup_succeeds: bool = all {
    run_phase == GlobalSetup,
    run_phase' = Groups,
    global_setup_ok' = true,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase,
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action global_setup_fails: bool = all {
    run_phase == GlobalSetup,
    run_phase' = GlobalTeardown,
    global_setup_ok' = false,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase,
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action finish_groups: bool = all {
    run_phase == Groups,
    GROUPS.forall(g => group_phase.get(g) == Complete),
    run_phase' = GlobalTeardown,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase,
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action run_global_teardown: bool = all {
    run_phase == GlobalTeardown,
    run_phase' = Done,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = true,
    group_phase' = group_phase,
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action start_group_setup(g: str): bool = all {
    run_phase == Groups,
    group_phase.get(g) == Pending,
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, InSetup),
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action group_setup_succeeds(g: str): bool = all {
    group_phase.get(g) == InSetup,
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, SetupOk),
    group_setup_ok' = group_setup_ok.put(g, true),
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action group_setup_fails(g: str): bool = all {
    group_phase.get(g) == InSetup,
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, SetupFailed),
    group_setup_ok' = group_setup_ok.put(g, false),
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action run_test(g: str, p: str): bool = all {
    group_setup_ok.get(g),
    group_phase.get(g) == SetupOk or group_phase.get(g) == InTests,
    participantsOf(g).contains(p),
    not(tests_ran.get(g).contains(p)),
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, InTests),
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran.put(g, tests_ran.get(g).union(Set(p))),
  }

  action start_group_teardown(g: str): bool = all {
    group_phase.get(g) == InTests or group_phase.get(g) == SetupFailed or group_phase.get(g) == SetupOk,
    group_phase.get(g) == SetupFailed or tests_ran.get(g) == participantsOf(g),
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, InTeardown),
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran,
    tests_ran' = tests_ran,
  }

  action run_group_teardown(g: str): bool = all {
    group_phase.get(g) == InTeardown,
    run_phase' = run_phase,
    global_setup_ok' = global_setup_ok,
    global_teardown_ran' = global_teardown_ran,
    group_phase' = group_phase.put(g, Complete),
    group_setup_ok' = group_setup_ok,
    group_teardowns_ran' = group_teardowns_ran.union(Set(g)),
    tests_ran' = tests_ran,
  }

  // STEP

  action step = {
    nondet g = GROUPS.oneOf()
    nondet p = participantsOf(g).oneOf()
    any {
      start_global_setup,
      global_setup_succeeds,
      global_setup_fails,
      finish_groups,
      run_global_teardown,
      start_group_setup(g),
      group_setup_succeeds(g),
      group_setup_fails(g),
      run_test(g, p),
      start_group_teardown(g),
      run_group_teardown(g),
    }
  }
}
