package snapshot

// SnapshotSummary contains aggregate statistics for a snapshot.
type SnapshotSummary struct {
	// TotalModules is the number of modules in the snapshot.
	TotalModules int
	// TotalBytes is the total reconstructed byte count across all modules.
	TotalBytes uint64
	// ModifiedBytes is zero for full snapshots and equals the changed-byte
	// count for incremental snapshots (bytes that differ from the baseline).
	ModifiedBytes uint64
	// Version matches the snapshot's Version().
	Version uint64
}

// Summarize computes a SnapshotSummary for snap.
func Summarize(snap Snapshot) SnapshotSummary {
	data := snap.Data()
	var total uint64
	for _, b := range data {
		total += uint64(len(b))
	}

	var modified uint64
	if inc, ok := snap.(*coordinatorIncrementalSnapshot); ok {
		modified = countDeltaBytes(inc.delta)
	} else if inc2, ok := snap.(*incrementalSnapshot); ok {
		modified = countDeltaBytes(inc2.delta)
	}

	return SnapshotSummary{
		TotalModules:  len(data),
		TotalBytes:    total,
		ModifiedBytes: modified,
		Version:       snap.Version(),
	}
}

// countDeltaBytes counts the total number of entries across all per-module
// delta maps.
func countDeltaBytes(delta []map[uint32]byte) uint64 {
	var n uint64
	for _, m := range delta {
		n += uint64(len(m))
	}
	return n
}
