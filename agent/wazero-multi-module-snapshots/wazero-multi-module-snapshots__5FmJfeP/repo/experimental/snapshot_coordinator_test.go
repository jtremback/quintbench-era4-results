package experimental_test

import (
	"testing"

	"github.com/tetratelabs/wazero/experimental"
	"github.com/tetratelabs/wazero/experimental/snapshot"
	"github.com/tetratelabs/wazero/experimental/wazerotest"
)

func TestNewSnapshotCoordinator(t *testing.T) {
	c := experimental.NewSnapshotCoordinator()
	if c == nil {
		t.Fatal("NewSnapshotCoordinator returned nil")
	}

	// Verify it delegates correctly to snapshot.NewCoordinator().
	mod := wazerotest.NewModule(wazerotest.NewMemory(65536))
	mod.Memory().Write(0, []byte{1, 2, 3})

	snap, err := c.CaptureSnapshot(mod)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if snap.Version() != 1 {
		t.Errorf("expected version 1, got %d", snap.Version())
	}

	// Verify return type is *snapshot.Coordinator.
	var _ *snapshot.Coordinator = c
}
