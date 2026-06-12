// SnapshotCoordinator
// Models: version monotonicity, incremental consistency, chain ordering

module SnapshotCoordinator {

  // 1. TYPES
  type SnapshotKind =
    | Full
    | Incremental(int)

  type SnapRecord = {
    version: int,
    moduleCount: int,
    isIncremental: bool,
    baselineVer: int
  }

  type State = {
    nextVersion: int,
    snapshots: int -> SnapRecord,
    capturedVersions: Set[int],
    chainLen: int
  }

  // 2. PURE HELPERS

  pure def isIncrementalSnap(rec: SnapRecord): bool = rec.isIncremental

  pure def baselineOf(rec: SnapRecord): int = rec.baselineVer

  pure def snapConsistent(snap: SnapRecord, state: State): bool =
    if (snap.isIncremental) {
      val bver = snap.baselineVer
      state.capturedVersions.contains(bver) and
      state.snapshots.get(bver).moduleCount == snap.moduleCount
    } else {
      true
    }

  // 3. PURE FUNCTIONS

  pure def doCaptureSnapshot(state: State, moduleCount: int): { ok: bool, newState: State } =
    if (moduleCount <= 0) {
      { ok: false, newState: state }
    } else {
      val v = state.nextVersion
      val rec: SnapRecord = { version: v, moduleCount: moduleCount, isIncremental: false, baselineVer: 0 }
      val newSnaps = state.snapshots.put(v, rec)
      val newVers = state.capturedVersions.union(Set(v))
      {
        ok: true,
        newState: { ...state,
          nextVersion: v + 1,
          snapshots: newSnaps,
          capturedVersions: newVers
        }
      }
    }

  pure def doCaptureIncremental(state: State, baselineVer: int, moduleCount: int): { ok: bool, newState: State } =
    if (not(state.capturedVersions.contains(baselineVer))) {
      { ok: false, newState: state }
    } else {
      val baseline = state.snapshots.get(baselineVer)
      if (baseline.moduleCount != moduleCount) {
        { ok: false, newState: state }
      } else {
        val v = state.nextVersion
        val rec: SnapRecord = { version: v, moduleCount: moduleCount, isIncremental: true, baselineVer: baselineVer }
        val newSnaps = state.snapshots.put(v, rec)
        val newVers = state.capturedVersions.union(Set(v))
        {
          ok: true,
          newState: { ...state,
            nextVersion: v + 1,
            snapshots: newSnaps,
            capturedVersions: newVers
          }
        }
      }
    }

  // 4. STATE VARIABLES

  var nextVersion: int
  var snapshots: int -> SnapRecord
  var capturedVersions: Set[int]
  var chainLen: int

  val currentState: State = {
    nextVersion: nextVersion,
    snapshots: snapshots,
    capturedVersions: capturedVersions,
    chainLen: chainLen
  }

  // 5. INVARIANTS

  val versionStartsAtOne: bool = nextVersion >= 1

  val versionsMonotonic: bool =
    capturedVersions.forall(v => v < nextVersion)

  val noVersionGaps: bool =
    capturedVersions.size() == 0 or
    nextVersion == capturedVersions.size() + 1

  val incrementalConsistent: bool =
    capturedVersions.forall(v =>
      snapConsistent(snapshots.get(v), currentState)
    )

  val chainMonotonic: bool = chainLen >= 0

  val allSafe: bool =
    versionStartsAtOne and
    versionsMonotonic and
    noVersionGaps and
    incrementalConsistent and
    chainMonotonic

  // 6. WITNESSES

  val canHaveIncremental: bool = not(
    capturedVersions.exists(v => snapshots.get(v).isIncremental)
  )

  val canReachVersion3: bool = not(nextVersion >= 4)

  // 7. THIN ACTIONS

  action unchanged_all = all {
    nextVersion' = nextVersion,
    snapshots' = snapshots,
    capturedVersions' = capturedVersions,
    chainLen' = chainLen,
  }

  action captureSnapshotAction(moduleCount: int): bool = {
    val result = doCaptureSnapshot(currentState, moduleCount)
    if (result.ok) {
      all {
        nextVersion' = result.newState.nextVersion,
        snapshots' = result.newState.snapshots,
        capturedVersions' = result.newState.capturedVersions,
        chainLen' = chainLen + 1,
      }
    } else {
      unchanged_all
    }
  }

  action captureIncrementalAction(baselineVer: int, moduleCount: int): bool = {
    val result = doCaptureIncremental(currentState, baselineVer, moduleCount)
    if (result.ok) {
      all {
        nextVersion' = result.newState.nextVersion,
        snapshots' = result.newState.snapshots,
        capturedVersions' = result.newState.capturedVersions,
        chainLen' = chainLen + 1,
      }
    } else {
      unchanged_all
    }
  }

  // 8. INITIALIZATION

  action init = all {
    nextVersion' = 1,
    snapshots' = Map(),
    capturedVersions' = Set(),
    chainLen' = 0,
  }

  // 9. STEP ACTION

  action step = {
    nondet mcount = 1.to(3).oneOf()
    nondet baseVer = 1.to(5).oneOf()
    any {
      captureSnapshotAction(mcount),
      captureIncrementalAction(baseVer, mcount),
    }
  }
}
