package snapshot_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/tetratelabs/wazero/experimental/snapshot"
	"github.com/tetratelabs/wazero/experimental/wazerotest"
)

// wazerotest.NewFixedMemory rounds up to page boundaries.
// NewFixedMemory(n) for n <= 65536 gives 65536 bytes (1 page).
// NewFixedMemory(131072) gives 131072 bytes (2 pages).
const onePage = 65536
const twoPages = 131072

func newModule(size int) *wazerotest.Module {
	mem := wazerotest.NewFixedMemory(size)
	return wazerotest.NewModule(mem)
}

func setMemory(mod *wazerotest.Module, data []byte) {
	mem := mod.ExportMemory
	for i, b := range data {
		mem.WriteByte(uint32(i), b)
	}
}

func getMemory(mod *wazerotest.Module) []byte {
	mem := mod.ExportMemory
	b, _ := mem.Read(0, mem.Size())
	return b
}

// checkPrefix asserts that actual[:len(expected)] == expected
func checkPrefix(t *testing.T, label string, actual []byte, expected []byte) {
	t.Helper()
	if len(actual) < len(expected) {
		t.Errorf("%s: actual too short: len=%d, need %d", label, len(actual), len(expected))
		return
	}
	if !bytes.Equal(actual[:len(expected)], expected) {
		t.Errorf("%s: first %d bytes: got %v, want %v", label, len(expected), actual[:len(expected)], expected)
	}
}

// --- Tests ---

func TestCaptureSnapshot_NoModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot()
	if err == nil {
		t.Fatal("expected error for empty modules")
	}
	if !strings.Contains(err.Error(), "no modules") {
		t.Errorf("expected 'no modules' in error, got: %v", err)
	}
}

func TestCaptureSnapshot_NilModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(nil)
	if err == nil {
		t.Fatal("expected error for nil module")
	}
	if !strings.Contains(err.Error(), "module closed") {
		t.Errorf("expected 'module closed' in error, got: %v", err)
	}
}

func TestCaptureSnapshot_ClosedModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(64)
	m.Close(context.Background())

	_, err := c.CaptureSnapshot(m)
	if err == nil {
		t.Fatal("expected error for closed module")
	}
	if !strings.Contains(err.Error(), "module closed") {
		t.Errorf("expected 'module closed' in error, got: %v", err)
	}
}

func TestCaptureSnapshot_Basic(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8) // 65536 bytes (1 page)
	setMemory(m, []byte{1, 2, 3, 4, 5, 6, 7, 8})

	snap, err := c.CaptureSnapshot(m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if snap == nil {
		t.Fatal("expected non-nil snapshot")
	}
	if snap.Version() != 1 {
		t.Errorf("expected version 1, got %d", snap.Version())
	}
	data := snap.Data()
	if len(data) != 1 {
		t.Fatalf("expected 1 module, got %d", len(data))
	}
	// Module is page-aligned (65536 bytes), check first 8 bytes
	checkPrefix(t, "data[0]", data[0], []byte{1, 2, 3, 4, 5, 6, 7, 8})
	if len(data[0]) != onePage {
		t.Errorf("expected %d bytes, got %d", onePage, len(data[0]))
	}
}

func TestCaptureSnapshot_Immutability(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)
	setMemory(m, []byte{1, 2, 3, 4})

	snap, _ := c.CaptureSnapshot(m)
	data1 := snap.Data()
	data1[0][0] = 99 // mutate returned copy

	data2 := snap.Data()
	if data2[0][0] == 99 {
		t.Error("snapshot data should be immutable (each Data() returns independent copy)")
	}
}

func TestVersionMonotone(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)

	snap1, _ := c.CaptureSnapshot(m)
	snap2, _ := c.CaptureSnapshot(m)
	snap3, _ := c.CaptureSnapshot(m)

	if snap1.Version() != 1 {
		t.Errorf("expected version 1, got %d", snap1.Version())
	}
	if snap2.Version() != 2 {
		t.Errorf("expected version 2, got %d", snap2.Version())
	}
	if snap3.Version() != 3 {
		t.Errorf("expected version 3, got %d", snap3.Version())
	}
}

func TestVersionMonotoneAcrossTypes(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)

	snap1, _ := c.CaptureSnapshot(m)
	snap2, _ := c.CaptureIncremental(snap1, m)
	snap3, _ := c.CaptureSnapshot(m)

	if snap1.Version() != 1 {
		t.Errorf("expected version 1, got %d", snap1.Version())
	}
	if snap2.Version() != 2 {
		t.Errorf("expected version 2, got %d", snap2.Version())
	}
	if snap3.Version() != 3 {
		t.Errorf("expected version 3, got %d", snap3.Version())
	}
}

func TestCaptureIncremental_NilBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)
	_, err := c.CaptureIncremental(nil, m)
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "baseline snapshot is nil") {
		t.Errorf("expected 'baseline snapshot is nil', got: %v", err)
	}
}

func TestCaptureIncremental_ModuleCountMismatch(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	m2 := newModule(4)

	baseline, _ := c.CaptureSnapshot(m1) // 1 module

	_, err := c.CaptureIncremental(baseline, m1, m2) // 2 modules
	if err == nil {
		t.Fatal("expected error for module count mismatch")
	}
	if !strings.Contains(err.Error(), "module count mismatch") {
		t.Errorf("expected 'module count mismatch', got: %v", err)
	}
}

func TestCaptureIncremental_BasicDelta(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8)
	setMemory(m, []byte{1, 2, 3, 4, 5, 6, 7, 8})

	baseline, _ := c.CaptureSnapshot(m)

	// Modify some bytes
	m.ExportMemory.WriteByte(0, 10)
	m.ExportMemory.WriteByte(3, 40)

	incr, err := c.CaptureIncremental(baseline, m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if incr.Version() != 2 {
		t.Errorf("expected version 2, got %d", incr.Version())
	}

	data := incr.Data()
	if len(data) != 1 {
		t.Fatalf("expected 1 module")
	}
	// Check first 8 bytes (rest are zeros from page padding)
	checkPrefix(t, "incremental data", data[0], []byte{10, 2, 3, 40, 5, 6, 7, 8})
}

func TestCaptureIncremental_OnIncremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)
	setMemory(m, []byte{1, 2, 3, 4})

	snap1, _ := c.CaptureSnapshot(m)

	m.ExportMemory.WriteByte(0, 10)
	snap2, _ := c.CaptureIncremental(snap1, m)

	m.ExportMemory.WriteByte(1, 20)
	snap3, err := c.CaptureIncremental(snap2, m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	data := snap3.Data()
	checkPrefix(t, "chained incremental", data[0], []byte{10, 20, 3, 4})
}

func TestCompressedData_FullSnapshot(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(16)

	snap, _ := c.CaptureSnapshot(m)
	cd := snap.CompressedData()
	if len(cd) == 0 {
		t.Error("expected non-empty compressed data")
	}

	// Verify it's valid gzip
	r, err := gzip.NewReader(bytes.NewReader(cd))
	if err != nil {
		t.Fatalf("not valid gzip: %v", err)
	}
	r.Close()
}

func TestCompressedData_IncrementalSmaller(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Use a full page with varied data to make gzip less effective on baseline
	m := newModule(onePage)
	for i := 0; i < onePage; i++ {
		m.ExportMemory.WriteByte(uint32(i), byte(i*37%251)) // pseudo-random data
	}

	baseline, _ := c.CaptureSnapshot(m)
	baselineCD := baseline.CompressedData()

	// Make a single byte change
	m.ExportMemory.WriteByte(0, byte(m.ExportMemory.Size()>>8))

	incr, _ := c.CaptureIncremental(baseline, m)
	incrCD := incr.CompressedData()

	if len(incrCD) >= len(baselineCD) {
		t.Errorf("incremental compressed data (%d) should be smaller than baseline (%d)", len(incrCD), len(baselineCD))
	}
}

func TestTags(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)

	snap, _ := c.CaptureSnapshot(m)
	snap.SetTag("env", "test")
	snap.SetTag("version", "1.0")

	tags := snap.Tags()
	if tags["env"] != "test" {
		t.Errorf("expected tag env=test")
	}
	if tags["version"] != "1.0" {
		t.Errorf("expected tag version=1.0")
	}

	// Mutate returned copy
	tags["env"] = "prod"

	// Original should be unchanged
	tags2 := snap.Tags()
	if tags2["env"] != "test" {
		t.Error("tags should be immutable (each Tags() returns independent copy)")
	}
}

func TestCompare(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	setMemory(m1, []byte{1, 2, 3, 4})
	snap1, _ := c.CaptureSnapshot(m1)

	m2 := newModule(4)
	setMemory(m2, []byte{1, 5, 3, 7})
	snap2, _ := c.CaptureSnapshot(m2)

	diffs := snap1.Compare(snap2)
	// Both modules have the same size (65536 bytes), only bytes 1 and 3 differ
	if len(diffs) != 2 {
		t.Fatalf("expected 2 diffs, got %d: %v", len(diffs), diffs)
	}

	// diffs should be sorted by offset
	if diffs[0].Offset != 1 {
		t.Errorf("expected offset 1, got %d", diffs[0].Offset)
	}
	if diffs[0].OldValue != 2 || diffs[0].NewValue != 5 {
		t.Errorf("diff at offset 1: old=%d new=%d", diffs[0].OldValue, diffs[0].NewValue)
	}
	if diffs[1].Offset != 3 {
		t.Errorf("expected offset 3, got %d", diffs[1].Offset)
	}
	if diffs[1].OldValue != 4 || diffs[1].NewValue != 7 {
		t.Errorf("diff at offset 3: old=%d new=%d", diffs[1].OldValue, diffs[1].NewValue)
	}
}

func TestRestoreSnapshot_Basic(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8)
	setMemory(m, []byte{1, 2, 3, 4, 5, 6, 7, 8})

	snap, _ := c.CaptureSnapshot(m)

	// Change memory
	m.ExportMemory.WriteByte(0, 99)

	// Restore
	err := c.RestoreSnapshot(snap, m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	b, _ := m.ExportMemory.ReadByte(0)
	if b != 1 {
		t.Errorf("expected restored data[0]=1, got %d", b)
	}
}

func TestRestoreSnapshot_IncompatibleModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8)

	snap, _ := c.CaptureSnapshot(m) // 1 module

	m2 := newModule(8)
	err := c.RestoreSnapshot(snap, m, m2) // 2 modules
	if err == nil {
		t.Fatal("expected error for incompatible module")
	}
	if !strings.Contains(err.Error(), "incompatible module") {
		t.Errorf("expected 'incompatible module', got: %v", err)
	}
}

func TestRestoreSnapshot_InsufficientMemory(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Capture a 2-page snapshot (131072 bytes)
	mLarge := newModule(twoPages) // 131072 bytes (2 pages)
	snap, _ := c.CaptureSnapshot(mLarge)

	// Try to restore to a 1-page module (65536 bytes) - positional match
	mSmall := newModule(onePage) // 65536 bytes (1 page)
	err := c.RestoreSnapshot(snap, mSmall)
	if err == nil {
		t.Fatal("expected error for insufficient memory")
	}
	if snapshot.ErrorCode(err) != "insufficient_memory" {
		t.Errorf("expected error code 'insufficient_memory', got: %q (err: %v)", snapshot.ErrorCode(err), err)
	}
}

func TestRestoreSnapshot_IdentityMatching(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	m2 := newModule(4)
	setMemory(m1, []byte{1, 2, 3, 4})
	setMemory(m2, []byte{5, 6, 7, 8})

	snap, _ := c.CaptureSnapshot(m1, m2)

	// Modify both
	m1.ExportMemory.WriteByte(0, 99)
	m2.ExportMemory.WriteByte(0, 99)

	// Restore only m2 by identity (fewer modules than captured)
	err := c.RestoreSnapshot(snap, m2)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// m1 should NOT be restored (not passed)
	b1, _ := m1.ExportMemory.ReadByte(0)
	if b1 != 99 {
		t.Error("m1 should not be restored")
	}
	// m2 should be restored to its captured value
	b2, _ := m2.ExportMemory.ReadByte(0)
	if b2 != 5 {
		t.Errorf("m2 should be restored, got %d", b2)
	}
}

func TestRestoreSnapshot_PositionalFallback(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	m2 := newModule(4)
	setMemory(m1, []byte{1, 2, 3, 4})
	setMemory(m2, []byte{5, 6, 7, 8})

	snap, _ := c.CaptureSnapshot(m1, m2)

	// Create completely new modules (no identity match)
	n1 := newModule(4)
	n2 := newModule(4)

	// Restore with same count -> positional fallback
	err := c.RestoreSnapshot(snap, n1, n2)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	n1Data := getMemory(n1)
	n2Data := getMemory(n2)

	checkPrefix(t, "n1 positional restore", n1Data, []byte{1, 2, 3, 4})
	checkPrefix(t, "n2 positional restore", n2Data, []byte{5, 6, 7, 8})
}

func TestRestoreSnapshot_FewerModulesNoMatch(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	m2 := newModule(4)
	setMemory(m1, []byte{1, 2, 3, 4})
	setMemory(m2, []byte{5, 6, 7, 8})

	snap, _ := c.CaptureSnapshot(m1, m2)

	// New module, no identity match, fewer than captured
	n1 := newModule(4)
	err := c.RestoreSnapshot(snap, n1)
	// Should succeed (nil error) even though nothing matched
	if err != nil {
		t.Fatalf("expected nil error when no matches, got: %v", err)
	}
	// n1 should not be changed (still zeros in first 4 bytes)
	checkPrefix(t, "n1 should be unchanged", getMemory(n1), make([]byte, 4))
}

func TestRegistry(t *testing.T) {
	c1 := snapshot.NewCoordinator()
	c2 := snapshot.NewCoordinator()

	snapshot.Register("reg-test1", c1)
	snapshot.Register("reg-test2", c2)
	defer snapshot.Unregister("reg-test1")
	defer snapshot.Unregister("reg-test2")

	got, ok := snapshot.Get("reg-test1")
	if !ok || got != c1 {
		t.Error("expected to get c1")
	}

	got, ok = snapshot.Get("reg-test2")
	if !ok || got != c2 {
		t.Error("expected to get c2")
	}

	// Replace
	snapshot.Register("reg-test1", c2)
	got, ok = snapshot.Get("reg-test1")
	if !ok || got != c2 {
		t.Error("expected c1 to be replaced with c2")
	}

	snapshot.Unregister("reg-test1")
	_, ok = snapshot.Get("reg-test1")
	if ok {
		t.Error("expected test1 to be unregistered")
	}
}

func TestContextHelpers(t *testing.T) {
	c := snapshot.NewCoordinator()
	ctx := context.Background()

	// Without coordinator
	if snapshot.GetCoordinator(ctx) != nil {
		t.Error("expected nil coordinator in fresh context")
	}

	// With coordinator
	ctx2 := snapshot.WithCoordinator(ctx, c)
	if snapshot.GetCoordinator(ctx2) != c {
		t.Error("expected coordinator in context")
	}

	// Original context unchanged
	if snapshot.GetCoordinator(ctx) != nil {
		t.Error("original context should be unchanged")
	}
}

func TestSnapshotSummary_Full(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(16) // will be 65536 bytes (1 page)

	snap, _ := c.CaptureSnapshot(m)
	summary := snapshot.Summarize(snap)

	if summary.TotalModules != 1 {
		t.Errorf("expected TotalModules=1, got %d", summary.TotalModules)
	}
	// Module is page-aligned (65536 bytes)
	expectedBytes := uint64(m.ExportMemory.Size())
	if summary.TotalBytes != expectedBytes {
		t.Errorf("expected TotalBytes=%d, got %d", expectedBytes, summary.TotalBytes)
	}
	if summary.ModifiedBytes != 0 {
		t.Errorf("expected ModifiedBytes=0 for full snapshot, got %d", summary.ModifiedBytes)
	}
	if summary.Version != 1 {
		t.Errorf("expected Version=1, got %d", summary.Version)
	}
}

func TestSnapshotSummary_Incremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8) // 65536 bytes (1 page)
	setMemory(m, []byte{1, 2, 3, 4, 5, 6, 7, 8})

	base, _ := c.CaptureSnapshot(m)
	m.ExportMemory.WriteByte(0, 99)
	m.ExportMemory.WriteByte(1, 98)

	incr, _ := c.CaptureIncremental(base, m)
	summary := snapshot.Summarize(incr)

	if summary.TotalModules != 1 {
		t.Errorf("expected TotalModules=1, got %d", summary.TotalModules)
	}
	expectedBytes := uint64(m.ExportMemory.Size())
	if summary.TotalBytes != expectedBytes {
		t.Errorf("expected TotalBytes=%d, got %d", expectedBytes, summary.TotalBytes)
	}
	if summary.ModifiedBytes != 2 {
		t.Errorf("expected ModifiedBytes=2, got %d", summary.ModifiedBytes)
	}
	if summary.Version != 2 {
		t.Errorf("expected Version=2, got %d", summary.Version)
	}
}

func TestChain(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)

	ch := snapshot.NewChain()
	if ch.Len() != 0 {
		t.Error("expected empty chain")
	}
	if ch.Head() != nil {
		t.Error("expected nil head")
	}

	snap1, _ := c.CaptureSnapshot(m)
	snap2, _ := c.CaptureSnapshot(m)

	ch.Push(snap1)
	ch.Push(snap2)

	if ch.Len() != 2 {
		t.Errorf("expected len 2, got %d", ch.Len())
	}
	if ch.Head() != snap2 {
		t.Error("expected head to be snap2")
	}

	snaps := ch.Snapshots()
	if len(snaps) != 2 {
		t.Fatalf("expected 2 snapshots, got %d", len(snaps))
	}
	if snaps[0] != snap1 {
		t.Error("expected snaps[0] to be snap1")
	}
	if snaps[1] != snap2 {
		t.Error("expected snaps[1] to be snap2")
	}

	// Ensure returned slice is a copy
	snaps[0] = snap2
	if ch.Snapshots()[0] != snap1 {
		t.Error("Snapshots() should return a copy")
	}
}

func TestMarshalUnmarshal(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(8)
	setMemory(m, []byte{1, 2, 3, 4, 5, 6, 7, 8})

	snap, _ := c.CaptureSnapshot(m)
	snap.SetTag("env", "test")

	data, err := snapshot.MarshalSnapshot(snap)
	if err != nil {
		t.Fatalf("marshal error: %v", err)
	}
	if len(data) == 0 {
		t.Fatal("expected non-empty marshalled data")
	}

	// Verify it's valid JSON
	var obj map[string]interface{}
	if err := json.Unmarshal(data, &obj); err != nil {
		t.Fatalf("not valid JSON: %v", err)
	}

	restored, err := snapshot.UnmarshalSnapshot(data)
	if err != nil {
		t.Fatalf("unmarshal error: %v", err)
	}

	if restored.Version() != snap.Version() {
		t.Errorf("version mismatch: got %d, want %d", restored.Version(), snap.Version())
	}

	restoredData := restored.Data()
	// Check first 8 bytes
	checkPrefix(t, "marshal/unmarshal data", restoredData[0], []byte{1, 2, 3, 4, 5, 6, 7, 8})

	if restored.Tags()["env"] != "test" {
		t.Error("tags not preserved after marshal/unmarshal")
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
		t.Fatal("expected error for nil data")
	}
	_, err = snapshot.UnmarshalSnapshot([]byte{})
	if err == nil {
		t.Fatal("expected error for empty data")
	}
}

func TestConcurrentVersionMonotone(t *testing.T) {
	c := snapshot.NewCoordinator()
	var wg sync.WaitGroup
	versions := make(chan uint64, 200)

	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m := newModule(4)
			for j := 0; j < 10; j++ {
				snap, err := c.CaptureSnapshot(m)
				if err == nil {
					versions <- snap.Version()
				}
			}
		}()
	}

	wg.Wait()
	close(versions)

	seen := make(map[uint64]bool)
	for v := range versions {
		if seen[v] {
			t.Errorf("duplicate version: %d", v)
		}
		seen[v] = true
	}

	// Verify no gaps (all versions 1..max should be present)
	if len(seen) > 0 {
		max := uint64(0)
		for v := range seen {
			if v > max {
				max = v
			}
		}
		if uint64(len(seen)) != max {
			t.Errorf("version gaps detected: %d unique versions, max=%d", len(seen), max)
		}
	}
}

func TestErrorCode(t *testing.T) {
	c := snapshot.NewCoordinator()
	// Capture 2-page snapshot, restore to 1-page
	mLarge := newModule(twoPages) // 131072 bytes
	snap, _ := c.CaptureSnapshot(mLarge)

	mSmall := newModule(onePage) // 65536 bytes - too small for 131072-byte snapshot
	err := c.RestoreSnapshot(snap, mSmall)
	if err == nil {
		t.Fatal("expected error")
	}
	code := snapshot.ErrorCode(err)
	if code != "insufficient_memory" {
		t.Errorf("expected code 'insufficient_memory', got %q", code)
	}

	// Non-snapshot error
	code2 := snapshot.ErrorCode(fmt.Errorf("regular error"))
	if code2 != "" {
		t.Errorf("expected empty code for non-snapshot error, got %q", code2)
	}
}

func TestMultiModuleSnapshot(t *testing.T) {
	c := snapshot.NewCoordinator()
	m1 := newModule(4)
	m2 := newModule(4)
	setMemory(m1, []byte{1, 2, 3, 4})
	setMemory(m2, []byte{5, 6, 7, 8})

	snap, err := c.CaptureSnapshot(m1, m2)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	data := snap.Data()
	if len(data) != 2 {
		t.Fatalf("expected 2 modules, got %d", len(data))
	}
	checkPrefix(t, "module 0", data[0], []byte{1, 2, 3, 4})
	checkPrefix(t, "module 1", data[1], []byte{5, 6, 7, 8})
}

func TestIncrementalOnIncremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)
	setMemory(m, []byte{0, 0, 0, 0})

	snap1, _ := c.CaptureSnapshot(m)

	m.ExportMemory.WriteByte(0, 1)
	snap2, _ := c.CaptureIncremental(snap1, m) // [1, 0, 0, 0, ...]

	m.ExportMemory.WriteByte(1, 2)
	snap3, _ := c.CaptureIncremental(snap2, m) // [1, 2, 0, 0, ...]

	m.ExportMemory.WriteByte(2, 3)
	snap4, err := c.CaptureIncremental(snap3, m) // [1, 2, 3, 0, ...]
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	data := snap4.Data()
	checkPrefix(t, "chained incremental", data[0], []byte{1, 2, 3, 0})
}

func TestRestoreFromIncremental(t *testing.T) {
	c := snapshot.NewCoordinator()
	m := newModule(4)
	setMemory(m, []byte{1, 2, 3, 4})

	base, _ := c.CaptureSnapshot(m)
	m.ExportMemory.WriteByte(0, 10)
	incr, _ := c.CaptureIncremental(base, m)

	// Overwrite memory
	setMemory(m, []byte{0, 0, 0, 0})

	// Restore from incremental
	err := c.RestoreSnapshot(incr, m)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	actual := getMemory(m)
	checkPrefix(t, "restore from incremental", actual, []byte{10, 2, 3, 4})
}

var _ = strings.Contains
