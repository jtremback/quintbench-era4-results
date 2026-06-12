// SnapshotCoordinator
// Models the version counter, snapshot chain, and module-count invariants
// for the experimental/snapshot package.
module SnapshotCoordinator {

  // 1. TYPES
  type SnapshotKind = Full | Incremental

  type SnapRecord = {
    version:     int,
    kind:        SnapshotKind,
    moduleCount: int,
    baselineVer: int
  }

  // 2. CONSTANTS
  pure val MODULE_COUNTS = Set(1, 2, 3)

  // 3. STATE VARIABLES
  var nextVersion: int
  var snaps: int -> SnapRecord
  var snapCount: int

  // 4. PURE FUNCTIONS

  pure def sentinel: SnapRecord =
    { version: 0, kind: Full, moduleCount: 0, baselineVer: 0 }

  pure def getSnap(snaps_map: int -> SnapRecord, ver: int): SnapRecord =
    if (snaps_map.keys().contains(ver))
      snaps_map.get(ver)
    else
      sentinel

  pure def baselineExists(snaps_map: int -> SnapRecord, baseVer: int): bool =
    snaps_map.keys().contains(baseVer)

  pure def buildFull(ver: int, nModules: int): SnapRecord =
    { version: ver, kind: Full, moduleCount: nModules, baselineVer: 0 }

  pure def buildIncremental(ver: int, nModules: int, baseVer: int): SnapRecord =
    { version: ver, kind: Incremental, moduleCount: nModules, baselineVer: baseVer }

  // Returns the effective module count for a snapshot at 'ver'.
  // For Full: its own moduleCount. For Incremental: its baseline's moduleCount.
  pure def effectiveModuleCount(snaps_map: int -> SnapRecord, ver: int): int =
    val rec = getSnap(snaps_map, ver)
    if (rec.kind == Full)
      rec.moduleCount
    else
      getSnap(snaps_map, rec.baselineVer).moduleCount

  // 5. INVARIANTS

  val versionsConsistent: bool =
    snaps.keys().forall(v =>
      val rec = snaps.get(v)
      and {
        rec.version == v,
        v >= 1,
        v < nextVersion
      }
    )

  val versionCounterInvariant: bool =
    snapCount == snaps.keys().size() and nextVersion == snapCount + 1

  val incrementalBaselineValid: bool =
    snaps.keys().forall(v =>
      val rec = snaps.get(v)
      if (rec.kind == Incremental)
        and {
          baselineExists(snaps, rec.baselineVer),
          rec.baselineVer < v
        }
      else
        true
    )

  val incrementalModuleCountMatches: bool =
    snaps.keys().forall(v =>
      val rec = snaps.get(v)
      if (rec.kind == Incremental)
        effectiveModuleCount(snaps, rec.baselineVer) == rec.moduleCount
      else
        true
    )

  val moduleCountsPositive: bool =
    snaps.keys().forall(v => snaps.get(v).moduleCount >= 1)

  val allInvariants: bool =
    and {
      versionsConsistent,
      versionCounterInvariant,
      incrementalBaselineValid,
      incrementalModuleCountMatches,
      moduleCountsPositive
    }

  // 6. WITNESSES (negated reachability -- VIOLATION = good)

  val canCaptureIncremental: bool =
    not(snaps.keys().exists(v => snaps.get(v).kind == Incremental))

  val canCaptureThree: bool = not(snapCount >= 3)

  // 7. ACTIONS

  action init = all {
    nextVersion' = 1,
    snaps'       = Map(),
    snapCount'   = 0
  }

  action captureSnapshot(nModules: int): bool = all {
    MODULE_COUNTS.contains(nModules),
    val ver = nextVersion
    val rec = buildFull(ver, nModules)
    all {
      nextVersion' = nextVersion + 1,
      snaps'       = snaps.put(ver, rec),
      snapCount'   = snapCount + 1
    }
  }

  action captureIncremental(baselineVer: int, nModules: int): bool = all {
    baselineExists(snaps, baselineVer),
    MODULE_COUNTS.contains(nModules),
    effectiveModuleCount(snaps, baselineVer) == nModules,
    val ver = nextVersion
    val rec = buildIncremental(ver, nModules, baselineVer)
    all {
      nextVersion' = nextVersion + 1,
      snaps'       = snaps.put(ver, rec),
      snapCount'   = snapCount + 1
    }
  }

  // 8. STEP
  action step = {
    nondet nMods    = MODULE_COUNTS.oneOf()
    nondet baseVer  = 0.to(10).oneOf()
    any {
      captureSnapshot(nMods),
      captureIncremental(baseVer, nMods)
    }
  }
}
