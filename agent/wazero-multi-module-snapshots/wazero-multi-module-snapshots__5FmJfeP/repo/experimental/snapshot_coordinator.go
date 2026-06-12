package experimental

import (
	"github.com/tetratelabs/wazero/experimental/snapshot"
)

// NewSnapshotCoordinator returns a new snapshot.Coordinator for capturing
// and restoring multi-module WebAssembly memory snapshots.
func NewSnapshotCoordinator() *snapshot.Coordinator {
	return snapshot.NewCoordinator()
}
