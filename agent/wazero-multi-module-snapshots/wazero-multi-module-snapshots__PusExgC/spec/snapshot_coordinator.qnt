// SnapshotCoordinator
// Models: version monotonicity, incremental chain validity, module count rules.
module SnapshotCoordinator {

  type SnapshotKind =
    | Full({ moduleCount: int })
    | Incremental({ moduleCount: int, baselineVersion: int })

  type SnapshotRec = {
    version: int,
    kind: SnapshotKind
  }

  type State = {
    nextVersion: int,
    snapshots: int -> SnapshotRec,
    capturedVersions: Set[int]
  }

  pure val MODULE_COUNTS = Set(1, 2, 3)

  pure def getModuleCount(snap: SnapshotRec): int =
    match snap.kind {
      | Full(f) => f.moduleCount
      | Incremental(inc) => inc.moduleCount
    }

  pure def isIncremental(snap: SnapshotRec): bool =
    match snap.kind {
      | Full(_) => false
      | Incremental(_) => true
    }

  pure def getBaselineVersion(snap: SnapshotRec): int =
    match snap.kind {
      | Full(_) => -1
      | Incremental(inc) => inc.baselineVersion
    }

  pure def captureFullSnapshot(state: State, moduleCount: int): { success: bool, newState: State, snap: SnapshotRec } =
    if (moduleCount <= 0) {
      val dummy: SnapshotRec = { version: 0, kind: Full({ moduleCount: 0 }) }
      { success: false, newState: state, snap: dummy }
    } else {
      val v = state.nextVersion
      val snap: SnapshotRec = { version: v, kind: Full({ moduleCount: moduleCount }) }
      val newState: State = {
        nextVersion: state.nextVersion + 1,
        snapshots: state.snapshots.put(v, snap),
        capturedVersions: state.capturedVersions.union(Set(v))
      }
      { success: true, newState: newState, snap: snap }
    }

  pure def captureIncrementalSnapshot(state: State, baselineVersion: int, moduleCount: int): { success: bool, newState: State, snap: SnapshotRec } = {
    val dummy: SnapshotRec = { version: 0, kind: Full({ moduleCount: 0 }) }
    if (not(state.capturedVersions.contains(baselineVersion))) {
      { success: false, newState: state, snap: dummy }
    } else {
      val baseline = state.snapshots.get(baselineVersion)
      val baselineModuleCount = getModuleCount(baseline)
      if (moduleCount != baselineModuleCount) {
        { success: false, newState: state, snap: dummy }
      } else {
        val v = state.nextVersion
        val snap: SnapshotRec = { version: v, kind: Incremental({ moduleCount: moduleCount, baselineVersion: baselineVersion }) }
        val newState: State = {
          nextVersion: state.nextVersion + 1,
          snapshots: state.snapshots.put(v, snap),
          capturedVersions: state.capturedVersions.union(Set(v))
        }
        { success: true, newState: newState, snap: snap }
      }
    }
  }

  var nextVersion: int
  var snapshots: int -> SnapshotRec
  var capturedVersions: Set[int]

  val currentState: State = {
    nextVersion: nextVersion,
    snapshots: snapshots,
    capturedVersions: capturedVersions
  }

  val versionsMonotonic: bool =
    capturedVersions.forall(v => v >= 1 and v < nextVersion)

  val nextVersionValid: bool = nextVersion >= 1

  val incrementalBaselinesValid: bool =
    capturedVersions.forall(v =>
      isIncremental(snapshots.get(v))
        implies capturedVersions.contains(getBaselineVersion(snapshots.get(v)))
    )

  val snapshotVersionsConsistent: bool =
    capturedVersions.forall(v => snapshots.get(v).version == v)

  val allInvariants: bool =
    versionsMonotonic
    and nextVersionValid
    and incrementalBaselinesValid
    and snapshotVersionsConsistent

  // Witness: can we reach a state with an incremental snapshot?
  val canCaptureIncremental: bool =
    not(capturedVersions.exists(v => isIncremental(snapshots.get(v))))

  // Witness: can we reach multiple versions?
  val canReachMultipleVersions: bool =
    not(nextVersion >= 3)

  action unchanged_all = all {
    nextVersion' = nextVersion,
    snapshots' = snapshots,
    capturedVersions' = capturedVersions,
  }

  action doCaptureFull(moduleCount: int): bool = {
    val result = captureFullSnapshot(currentState, moduleCount)
    if (result.success) {
      all {
        nextVersion' = result.newState.nextVersion,
        snapshots' = result.newState.snapshots,
        capturedVersions' = result.newState.capturedVersions,
      }
    } else {
      unchanged_all
    }
  }

  action doCaptureIncremental(baselineVersion: int, moduleCount: int): bool = {
    val result = captureIncrementalSnapshot(currentState, baselineVersion, moduleCount)
    if (result.success) {
      all {
        nextVersion' = result.newState.nextVersion,
        snapshots' = result.newState.snapshots,
        capturedVersions' = result.newState.capturedVersions,
      }
    } else {
      unchanged_all
    }
  }

  action init = all {
    nextVersion' = 1,
    snapshots' = Map(),
    capturedVersions' = Set(),
  }

  action step = {
    nondet mc = MODULE_COUNTS.oneOf()
    nondet bv = Set(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10).oneOf()
    any {
      doCaptureFull(mc),
      doCaptureIncremental(bv, mc),
    }
  }
}
