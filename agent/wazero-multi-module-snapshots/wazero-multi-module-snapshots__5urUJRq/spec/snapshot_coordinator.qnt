// Snapshot Coordinator
// Models version monotonicity and incremental snapshot validity
module SnapshotCoordinator {

  // ===========================================
  // 1. TYPES
  // ===========================================

  type SnapKind =
    | Full
    | Incremental(int)

  type SnapRec = {
    version: int,
    kind: SnapKind,
    moduleCount: int
  }

  // ===========================================
  // 2. PURE FUNCTIONS
  // ===========================================

  pure def findSnap(snps: List[SnapRec], ver: int): bool =
    snps.foldl(false, (acc, s) => acc or (s.version == ver))

  pure def getModCount(snps: List[SnapRec], ver: int): int =
    snps.foldl(-1, (acc, s) => if (s.version == ver) s.moduleCount else acc)

  pure def allVersionsPositive(snps: List[SnapRec]): bool =
    snps.foldl(true, (acc, s) => acc and (s.version >= 1))

  pure def allModCountsPositive(snps: List[SnapRec]): bool =
    snps.foldl(true, (acc, s) => acc and (s.moduleCount > 0))

  pure def snapBaselineValid(snps: List[SnapRec], s: SnapRec): bool =
    match s.kind {
      | Full => true
      | Incremental(bv) => findSnap(snps, bv)
    }

  pure def incrementalBaselinesValid(snps: List[SnapRec]): bool =
    snps.foldl(true, (acc, s) => acc and snapBaselineValid(snps, s))

  pure def snapIsIncremental(s: SnapRec): bool =
    match s.kind {
      | Full => false
      | Incremental(_) => true
    }

  pure def hasIncremental(snps: List[SnapRec]): bool =
    snps.foldl(false, (acc, s) => acc or snapIsIncremental(s))

  pure def captureFullSnap(
    nv: int, snps: List[SnapRec], cc: int, modCount: int
  ): { ok: bool, nextVersion: int, snaps: List[SnapRec], captureCount: int } =
    if (modCount <= 0) {
      { ok: false, nextVersion: nv, snaps: snps, captureCount: cc }
    } else {
      val newSnap: SnapRec = {
        version: nv,
        kind: Full,
        moduleCount: modCount
      }
      {
        ok: true,
        nextVersion: nv + 1,
        snaps: snps.append(newSnap),
        captureCount: cc + 1
      }
    }

  pure def captureIncrSnap(
    nv: int, snps: List[SnapRec], cc: int, baselineVer: int, modCount: int
  ): { ok: bool, nextVersion: int, snaps: List[SnapRec], captureCount: int } =
    val baseExists = findSnap(snps, baselineVer)
    val baseModCount = getModCount(snps, baselineVer)
    if (not(baseExists)) {
      { ok: false, nextVersion: nv, snaps: snps, captureCount: cc }
    } else if (baseModCount != modCount) {
      { ok: false, nextVersion: nv, snaps: snps, captureCount: cc }
    } else {
      val newSnap: SnapRec = {
        version: nv,
        kind: Incremental(baselineVer),
        moduleCount: modCount
      }
      {
        ok: true,
        nextVersion: nv + 1,
        snaps: snps.append(newSnap),
        captureCount: cc + 1
      }
    }

  // ===========================================
  // 3. STATE VARIABLES
  // ===========================================

  var nextVersion: int
  var snaps: List[SnapRec]
  var captureCount: int

  // ===========================================
  // 4. INVARIANTS
  // ===========================================

  val versionAtLeastOne: bool =
    allVersionsPositive(snaps)

  val nextVersionConsistent: bool =
    nextVersion == captureCount + 1

  val incrementalHasValidBaseline: bool =
    incrementalBaselinesValid(snaps)

  val positiveModuleCount: bool =
    allModCountsPositive(snaps)

  val allInvariants: bool =
    and {
      versionAtLeastOne,
      nextVersionConsistent,
      incrementalHasValidBaseline,
      positiveModuleCount
    }

  // ===========================================
  // 5. WITNESSES
  // ===========================================

  val canReachIncremental: bool =
    not(hasIncremental(snaps))

  val canReachVersion3: bool =
    not(nextVersion >= 3)

  // ===========================================
  // 6. ACTIONS
  // ===========================================

  action unchanged_all = all {
    nextVersion' = nextVersion,
    snaps' = snaps,
    captureCount' = captureCount,
  }

  action doCaptureFull(modCount: int): bool = {
    val result = captureFullSnap(nextVersion, snaps, captureCount, modCount)
    if (result.ok) {
      all {
        nextVersion' = result.nextVersion,
        snaps' = result.snaps,
        captureCount' = result.captureCount,
      }
    } else {
      unchanged_all
    }
  }

  action doCaptureIncremental(baselineVer: int, modCount: int): bool = {
    val result = captureIncrSnap(nextVersion, snaps, captureCount, baselineVer, modCount)
    if (result.ok) {
      all {
        nextVersion' = result.nextVersion,
        snaps' = result.snaps,
        captureCount' = result.captureCount,
      }
    } else {
      unchanged_all
    }
  }

  // ===========================================
  // 7. INITIALIZATION
  // ===========================================

  action init = all {
    nextVersion' = 1,
    snaps' = List(),
    captureCount' = 0,
  }

  // ===========================================
  // 8. STEP
  // ===========================================

  action step = {
    nondet modCount = 1.to(3).oneOf()
    nondet baseVer = 1.to(5).oneOf()
    any {
      doCaptureFull(modCount),
      doCaptureIncremental(baseVer, modCount),
    }
  }
}
