// SnapshotCoordinator
// Models version monotonicity, incremental baseline validity, and restore matching
module SnapshotCoordinator {

  type ModuleId = int

  type SnapKind = Full | Incremental(int)

  type SnapRecord = {
    version: int,
    kind: SnapKind,
    moduleIds: List[ModuleId],
    moduleCount: int
  }

  type RestoreResult = RestoreOk | RestoreIncompMod

  // ===== STATE =====
  var nextVersion: int
  var snapshots: List[SnapRecord]
  var lastRestoreResult: RestoreResult

  // ===== PURE FUNCTIONS =====

  pure def emptySnap: SnapRecord =
    { version: -1, kind: Full, moduleIds: List(), moduleCount: 0 }

  pure def findSnapshotByVersion(snaps: List[SnapRecord], v: int): SnapRecord = {
    snaps.foldl(
      emptySnap,
      (acc, s) => if (s.version == v) s else acc
    )
  }

  pure def captureFullSnapshot(
    versionNum: int,
    modules: List[ModuleId]
  ): { success: bool, snap: SnapRecord } = {
    val mcount = modules.length()
    if (mcount == 0) {
      { success: false, snap: emptySnap }
    } else {
      {
        success: true,
        snap: { version: versionNum, kind: Full, moduleIds: modules, moduleCount: mcount }
      }
    }
  }

  pure def captureIncrementalSnapshot(
    versionNum: int,
    baseline: SnapRecord,
    modules: List[ModuleId]
  ): { success: bool, snap: SnapRecord } = {
    val mcount = modules.length()
    val baselineValid = baseline.version > 0
    val countMatches = mcount == baseline.moduleCount
    if (not(baselineValid)) {
      { success: false, snap: emptySnap }
    } else if (not(countMatches)) {
      { success: false, snap: emptySnap }
    } else {
      {
        success: true,
        snap: {
          version: versionNum,
          kind: Incremental(baseline.version),
          moduleIds: modules,
          moduleCount: mcount
        }
      }
    }
  }

  pure def matchModuleForRestore(
    snap: SnapRecord,
    restoreModules: List[ModuleId]
  ): RestoreResult =
    if (restoreModules.length() > snap.moduleCount) RestoreIncompMod else RestoreOk

  // Check kind for Incremental
  pure def getBaselineVersion(s: SnapRecord): int = {
    match s.kind {
      | Full => -1
      | Incremental(bv) => bv
    }
  }

  pure def isIncremental(s: SnapRecord): bool = {
    match s.kind {
      | Full => false
      | Incremental(_) => true
    }
  }

  // foldl-based forall for lists
  pure def listForall(lst: List[SnapRecord], pred: (SnapRecord) => bool): bool = {
    lst.foldl(true, (acc, s) => acc and pred(s))
  }

  // foldl-based exists for lists
  pure def listExists(lst: List[SnapRecord], pred: (SnapRecord) => bool): bool = {
    lst.foldl(false, (acc, s) => acc or pred(s))
  }

  // Check if baseline exists for incremental snap
  pure def hasValidBaselineCheck(s: SnapRecord, snaps: List[SnapRecord]): bool = {
    val bv = getBaselineVersion(s)
    if (bv < 0) true
    else snaps.foldl(false, (acc, b) => acc or b.version == bv)
  }

  // Check module count consistency for incremental
  pure def moduleCountCheck(s: SnapRecord, snaps: List[SnapRecord]): bool = {
    val bv = getBaselineVersion(s)
    if (bv < 0) true
    else {
      val baseline = findSnapshotByVersion(snaps, bv)
      s.moduleCount == baseline.moduleCount
    }
  }

  // ===== INVARIANTS =====

  val versionMonotone: bool =
    snapshots.indices().forall(i =>
      if (i == 0) snapshots.nth(i).version == 1
      else snapshots.nth(i).version == snapshots.nth(i - 1).version + 1
    )

  val versionConsistent: bool =
    nextVersion == snapshots.length() + 1

  val incrementalBaselinesValid: bool =
    listForall(snapshots, s => hasValidBaselineCheck(s, snapshots))

  val incrementalModuleCountsMatch: bool =
    listForall(snapshots, s => moduleCountCheck(s, snapshots))

  val allInvariants: bool =
    versionMonotone and
    versionConsistent and
    incrementalBaselinesValid and
    incrementalModuleCountsMatch

  // ===== WITNESSES =====

  val canHaveMultipleSnapshots: bool = not(snapshots.length() >= 2)

  val canHaveIncremental: bool = not(listExists(snapshots, s => isIncremental(s)))

  // ===== ACTIONS =====

  action init = all {
    nextVersion' = 1,
    snapshots' = List(),
    lastRestoreResult' = RestoreOk,
  }

  action captureSnapshot(modules: List[ModuleId]): bool = {
    val result = captureFullSnapshot(nextVersion, modules)
    if (result.success) {
      all {
        nextVersion' = nextVersion + 1,
        snapshots' = snapshots.append(result.snap),
        lastRestoreResult' = lastRestoreResult,
      }
    } else {
      all {
        nextVersion' = nextVersion,
        snapshots' = snapshots,
        lastRestoreResult' = lastRestoreResult,
      }
    }
  }

  action captureIncremental(baselineVersion: int, modules: List[ModuleId]): bool = {
    val baseline = findSnapshotByVersion(snapshots, baselineVersion)
    val result = captureIncrementalSnapshot(nextVersion, baseline, modules)
    if (result.success) {
      all {
        nextVersion' = nextVersion + 1,
        snapshots' = snapshots.append(result.snap),
        lastRestoreResult' = lastRestoreResult,
      }
    } else {
      all {
        nextVersion' = nextVersion,
        snapshots' = snapshots,
        lastRestoreResult' = lastRestoreResult,
      }
    }
  }

  action restoreSnapshot(snapVersion: int, restoreModules: List[ModuleId]): bool = {
    val snap = findSnapshotByVersion(snapshots, snapVersion)
    val result = matchModuleForRestore(snap, restoreModules)
    all {
      nextVersion' = nextVersion,
      snapshots' = snapshots,
      lastRestoreResult' = result,
    }
  }

  action step = {
    nondet mods = Set(
      List(1),
      List(1, 2),
      List(1, 2, 3),
      List(2)
    ).oneOf()
    nondet bv = 1.to(5).oneOf()
    nondet rv = 1.to(5).oneOf()
    nondet restoreMods = Set(
      List(1),
      List(1, 2),
      List(1, 2, 3),
      List(2)
    ).oneOf()
    any {
      captureSnapshot(mods),
      captureIncremental(bv, mods),
      restoreSnapshot(rv, restoreMods),
    }
  }
}
