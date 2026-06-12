package snapshot_test

import (
	"context"
	"sync"
	"testing"

	"github.com/tetratelabs/wazero/experimental/snapshot"
	"github.com/tetratelabs/wazero/experimental/wazerotest"
)

// makeModule creates a wazerotest.Module with the given memory content.
func makeModule(data []byte) *wazerotest.Module {
	mem := wazerotest.NewFixedMemory(wazerotest.PageSize)
	copy(mem.Bytes, data)
	return wazerotest.NewModule(mem)
}

// fillMemory writes bytes to a module memory starting at offset 0.
func fillMemory(m *wazerotest.Module, data []byte) {
	copy(m.ExportMemory.Bytes, data)
}

// -------------------------------------------------------------------------
// Basic CaptureSnapshot
// -------------------------------------------------------------------------

func TestCaptureSnapshotNoModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot()
	if err == nil {
		t.Fatal("expected error")
	}
	if !contains(err.Error(), "no modules") {
		t.Fatalf("want 'no modules', got %q", err.Error())
	}
}

func TestCaptureSnapshotNilModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(nil)
	if err == nil {
		t.Fatal("expected error")
	}
	if !contains(err.Error(), "module closed") {
		t.Fatalf("want 'module closed', got %q", err.Error())
	}
}

func TestCaptureSnapshotClosedModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{1, 2, 3})
	m.Close(context.Background())
	_, err := c.CaptureSnapshot(m)
	if err == nil {
		t.Fatal("expected error")
	}
	if !contains(err.Error(), "module closed") {
		t.Fatalf("want 'module closed', got %q", err.Error())
	}
}

func TestCaptureSnapshotBasic(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{10, 20, 30})
	snap, err := c.CaptureSnapshot(m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if snap.Version() != 1 {
		t.Fatalf("want version 1, got %d", snap.Version())
	}
	data := snap.Data()
	if len(data) != 1 {
		t.Fatalf("want 1 module, got %d", len(data))
	}
	// Memory is a full page; verify first 3 bytes.
	if data[0][0] != 10 || data[0][1] != 20 || data[0][2] != 30 {
		t.Fatalf("unexpected data: %v", data[0][:3])
	}
}

func TestCaptureSnapshotVersionMonotone(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	s1, _ := c.CaptureSnapshot(m)
	s2, _ := c.CaptureSnapshot(m)
	s3, _ := c.CaptureSnapshot(m)
	if s1.Version() != 1 || s2.Version() != 2 || s3.Version() != 3 {
		t.Fatalf("versions not monotone: %d %d %d", s1.Version(), s2.Version(), s3.Version())
	}
}

func TestCaptureSnapshotDataImmutable(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{1, 2, 3})
	snap, _ := c.CaptureSnapshot(m)

	// Mutate the returned data — should not affect future Data() calls.
	d1 := snap.Data()
	d1[0][0] = 99

	d2 := snap.Data()
	if d2[0][0] == 99 {
		t.Fatal("Data() should return a deep copy, not a shared slice")
	}
}

func TestCaptureSnapshotMultipleModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{1, 2})
	m2 := makeModule([]byte{3, 4})
	snap, err := c.CaptureSnapshot(m1, m2)
	if err != nil {
		t.Fatal(err)
	}
	data := snap.Data()
	if len(data) != 2 {
		t.Fatalf("want 2 modules, got %d", len(data))
	}
	if data[0][0] != 1 || data[1][0] != 3 {
		t.Fatalf("unexpected data")
	}
}

// -------------------------------------------------------------------------
// CompressedData
// -------------------------------------------------------------------------

func TestCompressedDataFull(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Use a large zeroed page so gzip compresses well.
	m := makeModule(nil)
	snap, _ := c.CaptureSnapshot(m)
	cd := snap.CompressedData()
	if len(cd) == 0 {
		t.Fatal("CompressedData should not be empty")
	}
}

func TestCompressedDataImmutable(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	snap, _ := c.CaptureSnapshot(m)
	cd1 := snap.CompressedData()
	cd1[0] = 0xFF
	cd2 := snap.CompressedData()
	if cd2[0] == 0xFF {
		t.Fatal("CompressedData should return a copy")
	}
}

// -------------------------------------------------------------------------
// Tags
// -------------------------------------------------------------------------

func TestTagsDeepCopy(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	snap, _ := c.CaptureSnapshot(m)
	snap.SetTag("env", "prod")

	t1 := snap.Tags()
	t1["env"] = "dev" // mutate the copy

	t2 := snap.Tags()
	if t2["env"] != "prod" {
		t.Fatal("Tags() should return a deep copy")
	}
}

// -------------------------------------------------------------------------
// CaptureIncremental
// -------------------------------------------------------------------------

func TestCaptureIncrementalNilBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	_, err := c.CaptureIncremental(nil, m)
	if err == nil || !contains(err.Error(), "baseline snapshot is nil") {
		t.Fatalf("want 'baseline snapshot is nil', got %v", err)
	}
}

func TestCaptureIncrementalModuleCountMismatch(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule(nil)
	full, _ := c.CaptureSnapshot(m1)

	m2 := makeModule(nil)
	m3 := makeModule(nil)
	_, err := c.CaptureIncremental(full, m2, m3)
	if err == nil || !contains(err.Error(), "module count mismatch") {
		t.Fatalf("want 'module count mismatch', got %v", err)
	}
}

func TestCaptureIncrementalVersionContinues(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	s1, _ := c.CaptureSnapshot(m)
	s2, _ := c.CaptureIncremental(s1, m)
	if s2.Version() != 2 {
		t.Fatalf("want version 2, got %d", s2.Version())
	}
}

func TestCaptureIncrementalDataReconstructed(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{10, 20, 30})
	full, _ := c.CaptureSnapshot(m)

	// Change some bytes.
	fillMemory(m, []byte{10, 99, 30})
	inc, _ := c.CaptureIncremental(full, m)

	data := inc.Data()
	if data[0][0] != 10 || data[0][1] != 99 || data[0][2] != 30 {
		t.Fatalf("incremental Data() reconstructed incorrectly: %v", data[0][:3])
	}
}

func TestCaptureIncrementalCompressedSmaller(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Large module with typical content.
	mem := make([]byte, wazerotest.PageSize)
	for i := range mem {
		mem[i] = byte(i % 256)
	}
	m := makeModule(mem)
	full, _ := c.CaptureSnapshot(m)

	// Change just one byte.
	m.ExportMemory.Bytes[1000] = 0xFF
	inc, _ := c.CaptureIncremental(full, m)

	incLen := len(inc.CompressedData())
	fullLen := len(full.CompressedData())
	if incLen >= fullLen {
		t.Fatalf("incremental compressed (%d) should be strictly smaller than full (%d)",
			incLen, fullLen)
	}
}

func TestCaptureIncrementalChained(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{1, 2, 3})
	s1, _ := c.CaptureSnapshot(m)

	fillMemory(m, []byte{1, 5, 3})
	s2, _ := c.CaptureIncremental(s1, m)

	fillMemory(m, []byte{1, 5, 9})
	s3, _ := c.CaptureIncremental(s2, m) // s2 is itself incremental

	data := s3.Data()
	if data[0][0] != 1 || data[0][1] != 5 || data[0][2] != 9 {
		t.Fatalf("chained incremental Data() wrong: %v", data[0][:3])
	}
}

// -------------------------------------------------------------------------
// RestoreSnapshot
// -------------------------------------------------------------------------

func TestRestoreSnapshotMoreModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{1})
	snap, _ := c.CaptureSnapshot(m1)

	m2 := makeModule(nil)
	err := c.RestoreSnapshot(snap, m1, m2) // 2 modules, but snapshot has 1
	if err == nil || !contains(err.Error(), "incompatible module") {
		t.Fatalf("want 'incompatible module', got %v", err)
	}
}

func TestRestoreSnapshotByIdentity(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{42, 43, 44})
	snap, _ := c.CaptureSnapshot(m)

	// Change memory.
	fillMemory(m, []byte{0, 0, 0})

	// Restore using the same module reference.
	err := c.RestoreSnapshot(snap, m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if m.ExportMemory.Bytes[0] != 42 || m.ExportMemory.Bytes[1] != 43 {
		t.Fatalf("restore failed: %v", m.ExportMemory.Bytes[:3])
	}
}

func TestRestoreSnapshotByPosition(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{10})
	snap, _ := c.CaptureSnapshot(m1)

	// A different module, but count matches → positional.
	m2 := makeModule([]byte{0})
	err := c.RestoreSnapshot(snap, m2)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if m2.ExportMemory.Bytes[0] != 10 {
		t.Fatalf("positional restore failed: got %d, want 10", m2.ExportMemory.Bytes[0])
	}
}

func TestRestoreSnapshotFewerModulesIdentityMatch(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{1})
	m2 := makeModule([]byte{2})
	snap, _ := c.CaptureSnapshot(m1, m2)

	// Restore only m2 (identity).
	fillMemory(m1, []byte{0})
	fillMemory(m2, []byte{0})

	err := c.RestoreSnapshot(snap, m2) // fewer modules → identity only
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if m2.ExportMemory.Bytes[0] != 2 {
		t.Fatalf("identity restore failed: got %d, want 2", m2.ExportMemory.Bytes[0])
	}
	// m1 should NOT have been restored (not provided).
	if m1.ExportMemory.Bytes[0] != 0 {
		t.Fatal("m1 should not have been restored")
	}
}

func TestRestoreSnapshotInsufficientMemory(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil) // full page
	snap, _ := c.CaptureSnapshot(m)

	// A module with smaller memory (0 bytes).
	smallMem := &wazerotest.Memory{Bytes: []byte{}}
	smallMod := wazerotest.NewModule(smallMem)

	err := c.RestoreSnapshot(snap, smallMod)
	if err == nil {
		t.Fatal("expected error")
	}
	if snapshot.ErrorCode(err) != "insufficient_memory" {
		t.Fatalf("want error code 'insufficient_memory', got %q", snapshot.ErrorCode(err))
	}
}

func TestRestoreSnapshotNilReturnsNil(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{5})
	m2 := makeModule([]byte{6})
	snap, _ := c.CaptureSnapshot(m1, m2)

	// Provide a module not in the snapshot and fewer than captured.
	m3 := makeModule(nil)
	err := c.RestoreSnapshot(snap, m3)
	if err != nil {
		t.Fatalf("unmatched modules should silently skip, got: %v", err)
	}
}

// -------------------------------------------------------------------------
// Compare
// -------------------------------------------------------------------------

func TestCompare(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{1, 2, 3, 4})
	s1, _ := c.CaptureSnapshot(m)

	fillMemory(m, []byte{1, 9, 3, 7})
	s2, _ := c.CaptureSnapshot(m)

	diffs := s1.Compare(s2)
	if len(diffs) != 2 {
		t.Fatalf("want 2 diffs, got %d", len(diffs))
	}
	if diffs[0].Offset != 1 || diffs[0].OldValue != 2 || diffs[0].NewValue != 9 {
		t.Fatalf("unexpected diff[0]: %+v", diffs[0])
	}
	if diffs[1].Offset != 3 || diffs[1].OldValue != 4 || diffs[1].NewValue != 7 {
		t.Fatalf("unexpected diff[1]: %+v", diffs[1])
	}
}

// -------------------------------------------------------------------------
// Registry
// -------------------------------------------------------------------------

func TestRegistry(t *testing.T) {
	c1 := snapshot.NewCoordinator()
	snapshot.Register("mycoord", c1)

	got, ok := snapshot.Get("mycoord")
	if !ok || got != c1 {
		t.Fatal("Registry.Get failed")
	}

	// Replace.
	c2 := snapshot.NewCoordinator()
	snapshot.Register("mycoord", c2)
	got2, ok2 := snapshot.Get("mycoord")
	if !ok2 || got2 != c2 {
		t.Fatal("Registry replace failed")
	}

	snapshot.Unregister("mycoord")
	_, ok3 := snapshot.Get("mycoord")
	if ok3 {
		t.Fatal("expected entry removed after Unregister")
	}
}

// -------------------------------------------------------------------------
// Context helpers
// -------------------------------------------------------------------------

func TestContextHelpers(t *testing.T) {
	c := snapshot.NewCoordinator()
	ctx := snapshot.WithCoordinator(context.Background(), c)
	got := snapshot.GetCoordinator(ctx)
	if got != c {
		t.Fatal("GetCoordinator did not return the stored coordinator")
	}
}

func TestGetCoordinatorMissing(t *testing.T) {
	got := snapshot.GetCoordinator(context.Background())
	if got != nil {
		t.Fatal("expected nil for missing coordinator")
	}
}

// -------------------------------------------------------------------------
// Chain
// -------------------------------------------------------------------------

func TestChain(t *testing.T) {
	chain := snapshot.NewChain()
	if chain.Len() != 0 {
		t.Fatal("expected empty chain")
	}
	if chain.Head() != nil {
		t.Fatal("expected nil Head for empty chain")
	}

	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	s1, _ := c.CaptureSnapshot(m)
	s2, _ := c.CaptureSnapshot(m)

	chain.Push(s1)
	chain.Push(s2)

	if chain.Len() != 2 {
		t.Fatalf("want len=2, got %d", chain.Len())
	}
	if chain.Head() != s2 {
		t.Fatal("Head should return last pushed")
	}

	snaps := chain.Snapshots()
	if len(snaps) != 2 || snaps[0] != s1 || snaps[1] != s2 {
		t.Fatal("Snapshots() returned wrong order or content")
	}

	// Modifying the returned slice should not affect the chain.
	snaps[0] = s2
	if chain.Snapshots()[0] != s1 {
		t.Fatal("Snapshots() should return a copy")
	}
}

// -------------------------------------------------------------------------
// Summarize
// -------------------------------------------------------------------------

func TestSummarizeFull(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	snap, _ := c.CaptureSnapshot(m)

	sum := snapshot.Summarize(snap)
	if sum.TotalModules != 1 {
		t.Fatalf("want TotalModules=1, got %d", sum.TotalModules)
	}
	if sum.TotalBytes != uint64(wazerotest.PageSize) {
		t.Fatalf("want TotalBytes=%d, got %d", wazerotest.PageSize, sum.TotalBytes)
	}
	if sum.ModifiedBytes != 0 {
		t.Fatalf("want ModifiedBytes=0 for full snap, got %d", sum.ModifiedBytes)
	}
	if sum.Version != 1 {
		t.Fatalf("want Version=1, got %d", sum.Version)
	}
}

func TestSummarizeIncremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule(nil)
	full, _ := c.CaptureSnapshot(m)

	m.ExportMemory.Bytes[0] = 1
	m.ExportMemory.Bytes[1] = 2
	inc, _ := c.CaptureIncremental(full, m)

	sum := snapshot.Summarize(inc)
	if sum.ModifiedBytes != 2 {
		t.Fatalf("want ModifiedBytes=2, got %d", sum.ModifiedBytes)
	}
}

// -------------------------------------------------------------------------
// MarshalSnapshot / UnmarshalSnapshot
// -------------------------------------------------------------------------

func TestMarshalUnmarshal(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModule([]byte{10, 20, 30})
	snap, _ := c.CaptureSnapshot(m)
	snap.SetTag("key", "val")

	data, err := snapshot.MarshalSnapshot(snap)
	if err != nil {
		t.Fatalf("MarshalSnapshot: %v", err)
	}

	restored, err := snapshot.UnmarshalSnapshot(data)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}

	if restored.Version() != snap.Version() {
		t.Fatalf("version mismatch: want %d, got %d", snap.Version(), restored.Version())
	}
	tags := restored.Tags()
	if tags["key"] != "val" {
		t.Fatalf("tag not preserved: %v", tags)
	}
	d := restored.Data()
	if d[0][0] != 10 || d[0][1] != 20 || d[0][2] != 30 {
		t.Fatalf("data not preserved: %v", d[0][:3])
	}
}

func TestUnmarshalEmpty(t *testing.T) {
	_, err := snapshot.UnmarshalSnapshot(nil)
	if err == nil {
		t.Fatal("expected error for nil input")
	}
}

func TestMarshalNil(t *testing.T) {
	_, err := snapshot.MarshalSnapshot(nil)
	if err == nil {
		t.Fatal("expected error for nil snapshot")
	}
}

// -------------------------------------------------------------------------
// Concurrency
// -------------------------------------------------------------------------

func TestConcurrentCapture(t *testing.T) {
	c := snapshot.NewCoordinator()
	const goroutines = 20
	results := make([]snapshot.Snapshot, goroutines)
	var wg sync.WaitGroup
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		i := i
		go func() {
			defer wg.Done()
			m := makeModule(nil)
			snap, err := c.CaptureSnapshot(m)
			if err != nil {
				t.Errorf("goroutine %d: %v", i, err)
				return
			}
			results[i] = snap
		}()
	}
	wg.Wait()

	// All versions should be unique and in [1, goroutines].
	seen := make(map[uint64]bool)
	for _, snap := range results {
		if snap == nil {
			continue
		}
		v := snap.Version()
		if seen[v] {
			t.Fatalf("duplicate version %d", v)
		}
		seen[v] = true
		if v < 1 || v > goroutines {
			t.Fatalf("version %d out of range", v)
		}
	}
}

func TestConcurrentRegistry(t *testing.T) {
	const n = 50
	var wg sync.WaitGroup
	wg.Add(n * 3)
	for i := 0; i < n; i++ {
		i := i
		c := snapshot.NewCoordinator()
		go func() {
			defer wg.Done()
			snapshot.Register("concurrent", c)
		}()
		go func() {
			defer wg.Done()
			snapshot.Get("concurrent")
		}()
		go func() {
			defer wg.Done()
			if i%5 == 0 {
				snapshot.Unregister("concurrent")
			}
		}()
	}
	wg.Wait()
}

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (s == sub || len(sub) == 0 ||
		func() bool {
			for i := 0; i <= len(s)-len(sub); i++ {
				if s[i:i+len(sub)] == sub {
					return true
				}
			}
			return false
		}())
}
