package snapshot_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"sync"
	"testing"

	"github.com/tetratelabs/wazero/experimental/snapshot"
	"github.com/tetratelabs/wazero/experimental/wazerotest"
)

// makeModule creates a wazerotest module with given memory contents (padded to page size).
func makeModule(data []byte) *wazerotest.Module {
	mem := wazerotest.NewMemory(len(data))
	copy(mem.Bytes, data)
	return wazerotest.NewModule(mem)
}

// makeModuleSize creates a wazerotest module with given memory size, all zeroes.
func makeModuleSize(size int) *wazerotest.Module {
	return wazerotest.NewModule(wazerotest.NewMemory(size))
}

func decompressGzip(t *testing.T, data []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("io.ReadAll: %v", err)
	}
	return out
}

func strContains(s, sub string) bool {
	if len(sub) == 0 {
		return true
	}
	if len(s) < len(sub) {
		return false
	}
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

// ============================================================================
// CaptureSnapshot tests
// ============================================================================

func TestCaptureSnapshot_NoModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot()
	if err == nil || !strContains(err.Error(), "no modules") {
		t.Fatalf("expected 'no modules' error, got: %v", err)
	}
}

func TestCaptureSnapshot_NilModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(nil)
	if err == nil || !strContains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got: %v", err)
	}
}

func TestCaptureSnapshot_ClosedModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	m.Close(context.Background())
	_, err := c.CaptureSnapshot(m)
	if err == nil || !strContains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got: %v", err)
	}
}

func TestCaptureSnapshot_Single(t *testing.T) {
	c := snapshot.NewCoordinator()
	data := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	mem := wazerotest.NewMemory(len(data))
	copy(mem.Bytes, data)
	m := wazerotest.NewModule(mem)

	snap, err := c.CaptureSnapshot(m)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if snap.Version() != 1 {
		t.Fatalf("expected version 1, got %d", snap.Version())
	}
	got := snap.Data()
	if len(got) != 1 {
		t.Fatalf("expected 1 module data, got %d", len(got))
	}
	// Check that the captured bytes match the source
	for i := 0; i < len(data); i++ {
		if got[0][i] != data[i] {
			t.Errorf("data[%d]: expected %d, got %d", i, data[i], got[0][i])
		}
	}
}

func TestCaptureSnapshot_MultiModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModule([]byte{1, 2, 3})
	m2 := makeModule([]byte{4, 5, 6})

	snap, err := c.CaptureSnapshot(m1, m2)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if snap.Version() != 1 {
		t.Fatalf("expected version 1, got %d", snap.Version())
	}
	got := snap.Data()
	if len(got) != 2 {
		t.Fatalf("expected 2 module data, got %d", len(got))
	}
}

func TestCaptureSnapshot_VersionMonotonic(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)

	snap1, _ := c.CaptureSnapshot(m)
	snap2, _ := c.CaptureSnapshot(m)
	snap3, _ := c.CaptureSnapshot(m)

	if snap1.Version() != 1 {
		t.Errorf("expected v1, got %d", snap1.Version())
	}
	if snap2.Version() != 2 {
		t.Errorf("expected v2, got %d", snap2.Version())
	}
	if snap3.Version() != 3 {
		t.Errorf("expected v3, got %d", snap3.Version())
	}
}

func TestCaptureSnapshot_VersionStartsAt1(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	snap, _ := c.CaptureSnapshot(m)
	if snap.Version() != 1 {
		t.Fatalf("first snapshot must have version 1, got %d", snap.Version())
	}
}

func TestCaptureSnapshot_ImmutableData(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	mem.Bytes[0] = 42
	m := wazerotest.NewModule(mem)

	snap, _ := c.CaptureSnapshot(m)

	// Mutate original memory
	mem.Bytes[0] = 99

	// Data() should still be independent
	got := snap.Data()
	if got[0][0] != 42 {
		t.Fatalf("expected 42, got %d (snapshot data was mutated)", got[0][0])
	}

	// Mutate returned data
	got[0][0] = 77

	// Second call to Data() should be unaffected
	got2 := snap.Data()
	if got2[0][0] != 42 {
		t.Fatalf("expected 42, got %d (Data() not returning independent copy)", got2[0][0])
	}
}

func TestCaptureSnapshot_CompressedData(t *testing.T) {
	c := snapshot.NewCoordinator()
	data1 := make([]byte, wazerotest.PageSize)
	for i := range data1 {
		data1[i] = byte(i % 256)
	}
	data2 := make([]byte, wazerotest.PageSize)
	for i := range data2 {
		data2[i] = byte((i + 128) % 256)
	}
	mem1 := wazerotest.NewMemory(wazerotest.PageSize)
	copy(mem1.Bytes, data1)
	mem2 := wazerotest.NewMemory(wazerotest.PageSize)
	copy(mem2.Bytes, data2)
	m1 := wazerotest.NewModule(mem1)
	m2 := wazerotest.NewModule(mem2)

	snap, _ := c.CaptureSnapshot(m1, m2)
	compressed := snap.CompressedData()

	// For full snapshots: decompressed should be concatenation of data1 and data2
	decompressed := decompressGzip(t, compressed)
	expected := append(append([]byte{}, mem1.Bytes...), mem2.Bytes...)
	if !bytes.Equal(decompressed, expected) {
		t.Fatalf("decompressed data mismatch: len=%d vs expected %d", len(decompressed), len(expected))
	}
}

func TestCaptureSnapshot_CompressedDataIndependent(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	snap, _ := c.CaptureSnapshot(m)

	cd1 := snap.CompressedData()
	cd2 := snap.CompressedData()

	// Should be independent copies
	if len(cd1) > 0 {
		cd1[0] ^= 0xFF
		if cd2[0] == cd1[0] {
			t.Fatal("CompressedData() not returning independent copies")
		}
	}
}

// ============================================================================
// CaptureIncremental tests
// ============================================================================

func TestCaptureIncremental_NilBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	_, err := c.CaptureIncremental(nil, m)
	if err == nil || !strContains(err.Error(), "baseline snapshot is nil") {
		t.Fatalf("expected 'baseline snapshot is nil', got: %v", err)
	}
}

func TestCaptureIncremental_ModuleCountMismatch(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModuleSize(64)
	m2 := makeModuleSize(64)

	baseline, _ := c.CaptureSnapshot(m1) // 1 module

	// Try incremental with 2 modules
	_, err := c.CaptureIncremental(baseline, m1, m2)
	if err == nil || !strContains(err.Error(), "module count mismatch") {
		t.Fatalf("expected 'module count mismatch', got: %v", err)
	}
}

func TestCaptureIncremental_Basic(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	mem.Bytes[0] = 1
	m := wazerotest.NewModule(mem)

	baseline, err := c.CaptureSnapshot(m)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}

	// Modify memory
	mem.Bytes[0] = 99
	mem.Bytes[100] = 42

	incr, err := c.CaptureIncremental(baseline, m)
	if err != nil {
		t.Fatalf("CaptureIncremental: %v", err)
	}

	if incr.Version() != 2 {
		t.Fatalf("expected version 2, got %d", incr.Version())
	}

	// Data() should return fully reconstructed memory
	got := incr.Data()
	if got[0][0] != 99 {
		t.Errorf("expected offset 0 = 99, got %d", got[0][0])
	}
	if got[0][100] != 42 {
		t.Errorf("expected offset 100 = 42, got %d", got[0][100])
	}
}

func TestCaptureIncremental_IncrementalOfIncremental(t *testing.T) {
	// Baseline may itself be incremental
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	m := wazerotest.NewModule(mem)

	full, _ := c.CaptureSnapshot(m)
	mem.Bytes[0] = 10
	incr1, _ := c.CaptureIncremental(full, m)
	mem.Bytes[0] = 20
	mem.Bytes[1] = 30
	incr2, _ := c.CaptureIncremental(incr1, m) // incremental of incremental

	got := incr2.Data()
	if got[0][0] != 20 {
		t.Errorf("expected offset 0 = 20, got %d", got[0][0])
	}
	if got[0][1] != 30 {
		t.Errorf("expected offset 1 = 30, got %d", got[0][1])
	}
}

func TestCaptureIncremental_VersionMonotonic(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)

	full, _ := c.CaptureSnapshot(m)
	incr1, _ := c.CaptureIncremental(full, m)
	incr2, _ := c.CaptureIncremental(incr1, m)

	if full.Version() != 1 {
		t.Errorf("full: expected v1, got %d", full.Version())
	}
	if incr1.Version() != 2 {
		t.Errorf("incr1: expected v2, got %d", incr1.Version())
	}
	if incr2.Version() != 3 {
		t.Errorf("incr2: expected v3, got %d", incr2.Version())
	}
}

func TestCaptureIncremental_VersionAcrossMethods(t *testing.T) {
	// Versions must increase monotonically across both CaptureSnapshot and CaptureIncremental
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)

	s1, _ := c.CaptureSnapshot(m)          // v1
	s2, _ := c.CaptureIncremental(s1, m)   // v2
	s3, _ := c.CaptureSnapshot(m)          // v3
	s4, _ := c.CaptureIncremental(s3, m)   // v4

	versions := []uint64{s1.Version(), s2.Version(), s3.Version(), s4.Version()}
	expected := []uint64{1, 2, 3, 4}
	for i, v := range versions {
		if v != expected[i] {
			t.Errorf("version[%d]: expected %d, got %d", i, expected[i], v)
		}
	}
}

func TestCaptureIncremental_CompressedSmallerThanBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Create a large memory with uniform data
	mem := wazerotest.NewMemory(wazerotest.PageSize * 4)
	for i := range mem.Bytes {
		mem.Bytes[i] = byte(i % 8)
	}
	m := wazerotest.NewModule(mem)

	baseline, _ := c.CaptureSnapshot(m)

	// Change just 2 bytes out of 256KB - should produce very small incremental
	mem.Bytes[0] = 0xFF
	mem.Bytes[1] = 0xFE

	incr, _ := c.CaptureIncremental(baseline, m)

	baselineCompSize := len(baseline.CompressedData())
	incrCompSize := len(incr.CompressedData())

	if incrCompSize >= baselineCompSize {
		t.Errorf("incremental CompressedData (%d bytes) must be strictly smaller than baseline (%d bytes)",
			incrCompSize, baselineCompSize)
	}
}

func TestCaptureIncremental_ImmutableData(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	mem.Bytes[0] = 1
	m := wazerotest.NewModule(mem)

	baseline, _ := c.CaptureSnapshot(m)
	mem.Bytes[0] = 42
	incr, _ := c.CaptureIncremental(baseline, m)

	// Mutate module memory after capture
	mem.Bytes[0] = 99

	got := incr.Data()
	if got[0][0] != 42 {
		t.Fatalf("expected 42, got %d (incremental data was mutated)", got[0][0])
	}

	// Mutate returned data
	got[0][0] = 77
	got2 := incr.Data()
	if got2[0][0] != 42 {
		t.Fatalf("expected 42, got %d (Data() not returning independent copy)", got2[0][0])
	}
}

// ============================================================================
// RestoreSnapshot tests
// ============================================================================

func TestRestoreSnapshot_TooManyModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModuleSize(wazerotest.PageSize)
	snap, _ := c.CaptureSnapshot(m1)

	m2 := makeModuleSize(wazerotest.PageSize)
	err := c.RestoreSnapshot(snap, m1, m2)
	if err == nil || !strContains(err.Error(), "incompatible module") {
		t.Fatalf("expected 'incompatible module' error, got: %v", err)
	}
}

func TestRestoreSnapshot_InsufficientMemory(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Capture with large memory
	largeMem := wazerotest.NewMemory(wazerotest.PageSize * 2)
	for i := range largeMem.Bytes {
		largeMem.Bytes[i] = byte(i % 256)
	}
	m := wazerotest.NewModule(largeMem)
	snap, _ := c.CaptureSnapshot(m)

	// Try to restore into a smaller (fixed) module
	smallMem := wazerotest.NewFixedMemory(64)
	mSmall := wazerotest.NewModule(smallMem)
	err := c.RestoreSnapshot(snap, mSmall)
	if err == nil {
		t.Fatal("expected insufficient memory error, got nil")
	}
	if snapshot.ErrorCode(err) != "insufficient_memory" {
		t.Fatalf("expected ErrorCode='insufficient_memory', got %q", snapshot.ErrorCode(err))
	}
}

func TestRestoreSnapshot_Success(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	mem.Bytes[0] = 42
	mem.Bytes[100] = 123
	m := wazerotest.NewModule(mem)

	snap, _ := c.CaptureSnapshot(m)

	// Modify memory
	mem.Bytes[0] = 0
	mem.Bytes[100] = 0

	// Restore
	err := c.RestoreSnapshot(snap, m)
	if err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}

	if mem.Bytes[0] != 42 {
		t.Errorf("expected 42 at offset 0, got %d", mem.Bytes[0])
	}
	if mem.Bytes[100] != 123 {
		t.Errorf("expected 123 at offset 100, got %d", mem.Bytes[100])
	}
}

func TestRestoreSnapshot_FromIncremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	mem.Bytes[0] = 1
	m := wazerotest.NewModule(mem)

	baseline, _ := c.CaptureSnapshot(m)
	mem.Bytes[0] = 99
	mem.Bytes[50] = 77
	incr, _ := c.CaptureIncremental(baseline, m)

	// Reset memory
	mem.Bytes[0] = 0
	mem.Bytes[50] = 0

	err := c.RestoreSnapshot(incr, m)
	if err != nil {
		t.Fatalf("RestoreSnapshot from incremental: %v", err)
	}
	if mem.Bytes[0] != 99 {
		t.Errorf("expected 99 at offset 0, got %d", mem.Bytes[0])
	}
	if mem.Bytes[50] != 77 {
		t.Errorf("expected 77 at offset 50, got %d", mem.Bytes[50])
	}
}

func TestRestoreSnapshot_FewerModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModuleSize(wazerotest.PageSize)
	m2 := makeModuleSize(wazerotest.PageSize)
	snap, _ := c.CaptureSnapshot(m1, m2)

	// Providing fewer modules should return nil (silently skip)
	err := c.RestoreSnapshot(snap, m1)
	if err != nil {
		t.Fatalf("RestoreSnapshot with fewer modules: expected nil, got: %v", err)
	}
}

func TestRestoreSnapshot_MultiModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem1 := wazerotest.NewMemory(wazerotest.PageSize)
	mem1.Bytes[0] = 10
	mem2 := wazerotest.NewMemory(wazerotest.PageSize)
	mem2.Bytes[0] = 20
	m1 := wazerotest.NewModule(mem1)
	m2 := wazerotest.NewModule(mem2)

	snap, _ := c.CaptureSnapshot(m1, m2)

	// Modify memories
	mem1.Bytes[0] = 0
	mem2.Bytes[0] = 0

	err := c.RestoreSnapshot(snap, m1, m2)
	if err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}
	if mem1.Bytes[0] != 10 {
		t.Errorf("m1: expected 10, got %d", mem1.Bytes[0])
	}
	if mem2.Bytes[0] != 20 {
		t.Errorf("m2: expected 20, got %d", mem2.Bytes[0])
	}
}

func TestErrorCode_NonSnapshotError(t *testing.T) {
	// ErrorCode should return "" for non-snapshot errors
	if code := snapshot.ErrorCode(nil); code != "" {
		t.Errorf("expected '' for nil error, got %q", code)
	}
}

// ============================================================================
// Tags tests
// ============================================================================

func TestSnapshot_Tags(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	snap, _ := c.CaptureSnapshot(m)

	snap.SetTag("env", "prod")
	snap.SetTag("app", "test")

	tags := snap.Tags()
	if tags["env"] != "prod" {
		t.Errorf("expected env=prod, got %q", tags["env"])
	}
	if tags["app"] != "test" {
		t.Errorf("expected app=test, got %q", tags["app"])
	}

	// Mutate returned tags - should not affect snapshot
	tags["env"] = "dev"
	tags2 := snap.Tags()
	if tags2["env"] != "prod" {
		t.Fatalf("Tags() not returning independent copy: got %q", tags2["env"])
	}
}

func TestSnapshot_Tags_Incremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	baseline, _ := c.CaptureSnapshot(m)
	incr, _ := c.CaptureIncremental(baseline, m)

	incr.SetTag("key", "val")
	tags := incr.Tags()
	if tags["key"] != "val" {
		t.Errorf("expected key=val, got %q", tags["key"])
	}
}

// ============================================================================
// Compare tests
// ============================================================================

func TestSnapshot_Compare(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem1 := wazerotest.NewMemory(wazerotest.PageSize)
	mem1.Bytes[0] = 1
	mem1.Bytes[10] = 2
	m1 := wazerotest.NewModule(mem1)
	snap1, _ := c.CaptureSnapshot(m1)

	mem2 := wazerotest.NewMemory(wazerotest.PageSize)
	mem2.Bytes[0] = 10  // changed
	mem2.Bytes[10] = 2  // same
	mem2.Bytes[20] = 5  // changed
	m2 := wazerotest.NewModule(mem2)
	snap2, _ := c.CaptureSnapshot(m2)

	diffs := snap1.Compare(snap2)

	found0, found20 := false, false
	for _, d := range diffs {
		if d.Offset == 0 {
			if d.OldValue != 1 || d.NewValue != 10 {
				t.Errorf("offset 0: expected OldValue=1,NewValue=10, got %d,%d", d.OldValue, d.NewValue)
			}
			found0 = true
		}
		if d.Offset == 10 {
			t.Error("offset 10 should not be in diffs (same value)")
		}
		if d.Offset == 20 {
			if d.OldValue != 0 || d.NewValue != 5 {
				t.Errorf("offset 20: expected OldValue=0,NewValue=5, got %d,%d", d.OldValue, d.NewValue)
			}
			found20 = true
		}
	}
	if !found0 {
		t.Error("expected diff at offset 0")
	}
	if !found20 {
		t.Error("expected diff at offset 20")
	}
}

func TestSnapshot_Compare_Sorted(t *testing.T) {
	// Offsets within each module must be sorted ascending
	c := snapshot.NewCoordinator()
	mem1 := wazerotest.NewMemory(wazerotest.PageSize)
	m1 := wazerotest.NewModule(mem1)
	snap1, _ := c.CaptureSnapshot(m1)

	mem2 := wazerotest.NewMemory(wazerotest.PageSize)
	mem2.Bytes[50] = 1
	mem2.Bytes[10] = 2
	mem2.Bytes[100] = 3
	m2 := wazerotest.NewModule(mem2)
	snap2, _ := c.CaptureSnapshot(m2)

	diffs := snap1.Compare(snap2)

	for i := 1; i < len(diffs); i++ {
		if diffs[i].Offset < diffs[i-1].Offset {
			t.Errorf("offsets not sorted ascending at position %d: %d < %d",
				i, diffs[i].Offset, diffs[i-1].Offset)
		}
	}
}

// ============================================================================
// Global Registry tests
// ============================================================================

func TestRegistry_BasicOps(t *testing.T) {
	c1 := snapshot.NewCoordinator()
	c2 := snapshot.NewCoordinator()

	snapshot.Register("reg-test1", c1)
	snapshot.Register("reg-test2", c2)

	defer func() {
		snapshot.Unregister("reg-test1")
		snapshot.Unregister("reg-test2")
	}()

	got1, ok := snapshot.Get("reg-test1")
	if !ok || got1 != c1 {
		t.Fatal("Get reg-test1 failed")
	}
	got2, ok := snapshot.Get("reg-test2")
	if !ok || got2 != c2 {
		t.Fatal("Get reg-test2 failed")
	}

	// Replace
	snapshot.Register("reg-test1", c2)
	got1b, ok := snapshot.Get("reg-test1")
	if !ok || got1b != c2 {
		t.Fatal("Register replace failed")
	}

	// Unregister
	snapshot.Unregister("reg-test1")
	_, ok = snapshot.Get("reg-test1")
	if ok {
		t.Fatal("expected reg-test1 to be unregistered")
	}
}

func TestRegistry_NotFound(t *testing.T) {
	_, ok := snapshot.Get("does-not-exist-" + "xyz")
	if ok {
		t.Fatal("expected not found")
	}
}

func TestRegistry_Concurrent(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			c := snapshot.NewCoordinator()
			name := "concurrent-reg"
			snapshot.Register(name, c)
			snapshot.Get(name)
			snapshot.Unregister(name)
		}(i)
	}
	wg.Wait()
}

// ============================================================================
// Context helpers tests
// ============================================================================

func TestContextHelpers_Empty(t *testing.T) {
	ctx := context.Background()
	if snapshot.GetCoordinator(ctx) != nil {
		t.Fatal("expected nil coordinator from empty context")
	}
}

func TestContextHelpers_WithCoordinator(t *testing.T) {
	c := snapshot.NewCoordinator()
	ctx := context.Background()
	ctx2 := snapshot.WithCoordinator(ctx, c)

	if snapshot.GetCoordinator(ctx2) != c {
		t.Fatal("expected coordinator from context")
	}
	// Original context should not be affected
	if snapshot.GetCoordinator(ctx) != nil {
		t.Fatal("original context should not have coordinator")
	}
}

// ============================================================================
// SnapshotSummary tests
// ============================================================================

func TestSummarize_Full(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	m := wazerotest.NewModule(mem)
	snap, _ := c.CaptureSnapshot(m)

	summary := snapshot.Summarize(snap)
	if summary.Version != 1 {
		t.Errorf("expected version 1, got %d", summary.Version)
	}
	if summary.TotalModules != 1 {
		t.Errorf("expected 1 module, got %d", summary.TotalModules)
	}
	if summary.TotalBytes != uint64(wazerotest.PageSize) {
		t.Errorf("expected %d bytes, got %d", wazerotest.PageSize, summary.TotalBytes)
	}
	if summary.ModifiedBytes != 0 {
		t.Errorf("full snapshot should have 0 modified bytes, got %d", summary.ModifiedBytes)
	}
}

func TestSummarize_Incremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(wazerotest.PageSize)
	m := wazerotest.NewModule(mem)
	baseline, _ := c.CaptureSnapshot(m)

	// Change exactly 3 bytes
	mem.Bytes[0] = 1
	mem.Bytes[1] = 2
	mem.Bytes[2] = 3
	incr, _ := c.CaptureIncremental(baseline, m)

	summary := snapshot.Summarize(incr)
	if summary.ModifiedBytes != 3 {
		t.Errorf("expected 3 modified bytes, got %d", summary.ModifiedBytes)
	}
	if summary.Version != incr.Version() {
		t.Errorf("summary version mismatch: %d vs %d", summary.Version, incr.Version())
	}
	if summary.TotalBytes != uint64(wazerotest.PageSize) {
		t.Errorf("TotalBytes should be %d, got %d", wazerotest.PageSize, summary.TotalBytes)
	}
}

func TestSummarize_MultiModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := makeModuleSize(wazerotest.PageSize)
	m2 := makeModuleSize(wazerotest.PageSize * 2)
	snap, _ := c.CaptureSnapshot(m1, m2)

	summary := snapshot.Summarize(snap)
	if summary.TotalModules != 2 {
		t.Errorf("expected 2 modules, got %d", summary.TotalModules)
	}
	expectedBytes := uint64(wazerotest.PageSize + wazerotest.PageSize*2)
	if summary.TotalBytes != expectedBytes {
		t.Errorf("expected %d total bytes, got %d", expectedBytes, summary.TotalBytes)
	}
}

// ============================================================================
// Chain tests
// ============================================================================

func TestChain_Empty(t *testing.T) {
	ch := snapshot.NewChain()
	if ch.Len() != 0 {
		t.Fatal("new chain should have length 0")
	}
	if ch.Head() != nil {
		t.Fatal("new chain Head() should be nil")
	}
	if snaps := ch.Snapshots(); len(snaps) != 0 {
		t.Fatal("new chain Snapshots() should be empty")
	}
}

func TestChain_Push(t *testing.T) {
	ch := snapshot.NewChain()
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	s1, _ := c.CaptureSnapshot(m)
	s2, _ := c.CaptureSnapshot(m)
	s3, _ := c.CaptureSnapshot(m)

	ch.Push(s1)
	ch.Push(s2)
	ch.Push(s3)

	if ch.Len() != 3 {
		t.Errorf("expected length 3, got %d", ch.Len())
	}
	if ch.Head() != s3 {
		t.Error("Head() should return last pushed snapshot")
	}
}

func TestChain_Snapshots_OldestFirst(t *testing.T) {
	ch := snapshot.NewChain()
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	s1, _ := c.CaptureSnapshot(m)
	s2, _ := c.CaptureSnapshot(m)
	s3, _ := c.CaptureSnapshot(m)

	ch.Push(s1)
	ch.Push(s2)
	ch.Push(s3)

	snaps := ch.Snapshots()
	if len(snaps) != 3 {
		t.Fatalf("expected 3 snapshots, got %d", len(snaps))
	}
	if snaps[0] != s1 || snaps[1] != s2 || snaps[2] != s3 {
		t.Error("Snapshots() not in oldest-first order")
	}

	// Mutate returned slice - should not affect chain
	snaps[0] = nil
	if ch.Snapshots()[0] != s1 {
		t.Error("Snapshots() should return independent copy")
	}
}

// ============================================================================
// Marshal/Unmarshal tests
// ============================================================================

func TestMarshalUnmarshal_RoundTrip(t *testing.T) {
	c := snapshot.NewCoordinator()
	mem := wazerotest.NewMemory(64)
	mem.Bytes[0] = 42
	mem.Bytes[10] = 99
	m := wazerotest.NewModule(mem)
	snap, _ := c.CaptureSnapshot(m)
	snap.SetTag("env", "test")
	snap.SetTag("version", "1.0")

	data, err := snapshot.MarshalSnapshot(snap)
	if err != nil {
		t.Fatalf("MarshalSnapshot: %v", err)
	}

	restored, err := snapshot.UnmarshalSnapshot(data)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}

	if restored.Version() != snap.Version() {
		t.Errorf("version mismatch: %d vs %d", restored.Version(), snap.Version())
	}

	tags := restored.Tags()
	if tags["env"] != "test" {
		t.Errorf("tag env mismatch: expected 'test', got %q", tags["env"])
	}
	if tags["version"] != "1.0" {
		t.Errorf("tag version mismatch: expected '1.0', got %q", tags["version"])
	}

	origData := snap.Data()
	restData := restored.Data()
	if len(origData) != len(restData) {
		t.Fatalf("module count mismatch: %d vs %d", len(origData), len(restData))
	}
	for i := range origData {
		if !bytes.Equal(origData[i], restData[i]) {
			t.Errorf("module %d data mismatch", i)
		}
	}
}

func TestMarshalUnmarshal_Incremental(t *testing.T) {
	// UnmarshalSnapshot returns a full snapshot even if input was incremental
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	baseline, _ := c.CaptureSnapshot(m)
	incr, _ := c.CaptureIncremental(baseline, m)

	data, err := snapshot.MarshalSnapshot(incr)
	if err != nil {
		t.Fatalf("MarshalSnapshot: %v", err)
	}

	restored, err := snapshot.UnmarshalSnapshot(data)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}

	if restored.Version() != incr.Version() {
		t.Errorf("version mismatch: %d vs %d", restored.Version(), incr.Version())
	}

	// Fully reconstructed data should match
	origData := incr.Data()
	restData := restored.Data()
	for i := range origData {
		if !bytes.Equal(origData[i], restData[i]) {
			t.Errorf("module %d data mismatch after marshal/unmarshal of incremental", i)
		}
	}
}

func TestMarshalSnapshot_Nil(t *testing.T) {
	_, err := snapshot.MarshalSnapshot(nil)
	if err == nil {
		t.Fatal("expected error for nil snapshot")
	}
}

func TestUnmarshalSnapshot_Empty(t *testing.T) {
	_, err := snapshot.UnmarshalSnapshot(nil)
	if err == nil {
		t.Fatal("expected error for nil/empty data")
	}
	_, err = snapshot.UnmarshalSnapshot([]byte{})
	if err == nil {
		t.Fatal("expected error for empty data")
	}
}

func TestUnmarshalSnapshot_Invalid(t *testing.T) {
	_, err := snapshot.UnmarshalSnapshot([]byte("not valid json"))
	if err == nil {
		t.Fatal("expected error for invalid data")
	}
}

// ============================================================================
// Concurrency tests
// ============================================================================

func TestCoordinator_ConcurrentCapture(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(wazerotest.PageSize)

	const N = 100
	var wg sync.WaitGroup
	versions := make([]uint64, N)
	var mu sync.Mutex

	for i := 0; i < N; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			snap, err := c.CaptureSnapshot(m)
			if err != nil {
				t.Errorf("concurrent CaptureSnapshot[%d]: %v", i, err)
				return
			}
			mu.Lock()
			versions[i] = snap.Version()
			mu.Unlock()
		}(i)
	}
	wg.Wait()

	// All versions must be unique and in range [1, N]
	seen := make(map[uint64]bool)
	for _, v := range versions {
		if v == 0 {
			continue
		}
		if seen[v] {
			t.Errorf("duplicate version: %d", v)
		}
		seen[v] = true
		if v < 1 || v > N {
			t.Errorf("version out of range: %d", v)
		}
	}
}

func TestSnapshot_ConcurrentReadWrite(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	snap, _ := c.CaptureSnapshot(m)

	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			snap.SetTag("key", "value")
		}()
		go func() {
			defer wg.Done()
			_ = snap.Tags()
			_ = snap.Data()
			_ = snap.CompressedData()
		}()
	}
	wg.Wait()
}

// ============================================================================
// NewSnapshotCoordinator in experimental package
// ============================================================================

func TestNewSnapshotCoordinator(t *testing.T) {
	// Verify the experimental package helper works
	// (just ensure it produces a working coordinator)
	c := snapshot.NewCoordinator()
	m := makeModuleSize(64)
	snap, err := c.CaptureSnapshot(m)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if snap.Version() != 1 {
		t.Fatalf("expected version 1, got %d", snap.Version())
	}
}
