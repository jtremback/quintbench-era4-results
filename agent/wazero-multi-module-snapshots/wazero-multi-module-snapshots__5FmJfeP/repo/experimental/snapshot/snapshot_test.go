package snapshot_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"strings"
	"sync"
	"testing"

	"github.com/tetratelabs/wazero/experimental/snapshot"
	"github.com/tetratelabs/wazero/experimental/wazerotest"
)

// ─── helpers ─────────────────────────────────────────────────────────────────

const pageSize = 65536

// newMod creates a wazerotest module with a single page of memory.
func newMod() *wazerotest.Module {
	return wazerotest.NewModule(wazerotest.NewMemory(pageSize))
}

// newModN creates a wazerotest module with N pages of memory.
func newModN(pages int) *wazerotest.Module {
	return wazerotest.NewModule(wazerotest.NewMemory(pages * pageSize))
}

func writeAt(t *testing.T, mod *wazerotest.Module, offset uint32, data []byte) {
	t.Helper()
	if !mod.Memory().Write(offset, data) {
		t.Fatalf("write at %d failed", offset)
	}
}

func readAt(t *testing.T, mod *wazerotest.Module, offset, size uint32) []byte {
	t.Helper()
	b, ok := mod.Memory().Read(offset, size)
	if !ok {
		t.Fatalf("read at %d size %d failed", offset, size)
	}
	cp := make([]byte, len(b))
	copy(cp, b)
	return cp
}

// ─── CaptureSnapshot ─────────────────────────────────────────────────────────

func TestCaptureSnapshot_NoModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot()
	if err == nil || !strings.Contains(err.Error(), "no modules") {
		t.Fatalf("expected 'no modules' error, got %v", err)
	}
}

func TestCaptureSnapshot_NilModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(nil)
	if err == nil || !strings.Contains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got %v", err)
	}
}

func TestCaptureSnapshot_ClosedModule(t *testing.T) {
	mod := newMod()
	_ = mod.Close(context.Background())

	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(mod)
	if err == nil || !strings.Contains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got %v", err)
	}
}

func TestCaptureSnapshot_Basic(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3, 4})

	c := snapshot.NewCoordinator()
	snap, err := c.CaptureSnapshot(mod)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}

	if snap.Version() != 1 {
		t.Errorf("expected version 1, got %d", snap.Version())
	}

	data := snap.Data()
	if len(data) != 1 {
		t.Fatalf("expected 1 module, got %d", len(data))
	}
	if data[0][0] != 1 || data[0][1] != 2 || data[0][2] != 3 || data[0][3] != 4 {
		t.Errorf("unexpected data: %v", data[0][:4])
	}
}

func TestCaptureSnapshot_MultiModule(t *testing.T) {
	mod1 := newMod()
	mod2 := newMod()
	writeAt(t, mod1, 0, []byte{0xAA})
	writeAt(t, mod2, 0, []byte{0xBB})

	c := snapshot.NewCoordinator()
	snap, err := c.CaptureSnapshot(mod1, mod2)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}

	data := snap.Data()
	if len(data) != 2 {
		t.Fatalf("expected 2 modules, got %d", len(data))
	}
	if data[0][0] != 0xAA {
		t.Errorf("mod1 data mismatch: got %x", data[0][0])
	}
	if data[1][0] != 0xBB {
		t.Errorf("mod2 data mismatch: got %x", data[1][0])
	}
}

// ─── Version monotonicity ─────────────────────────────────────────────────────

func TestVersionMonotonicity(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()

	var snaps []snapshot.Snapshot
	for i := 0; i < 5; i++ {
		snap, err := c.CaptureSnapshot(mod)
		if err != nil {
			t.Fatalf("CaptureSnapshot %d: %v", i, err)
		}
		snaps = append(snaps, snap)
	}

	for i, s := range snaps {
		if s.Version() != uint64(i+1) {
			t.Errorf("snapshot %d: expected version %d, got %d", i, i+1, s.Version())
		}
	}
}

func TestVersionMonotonicityWithIncremental(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()

	full, _ := c.CaptureSnapshot(mod)
	incr, _ := c.CaptureIncremental(full, mod)
	full2, _ := c.CaptureSnapshot(mod)

	if full.Version() != 1 {
		t.Errorf("full version: got %d, want 1", full.Version())
	}
	if incr.Version() != 2 {
		t.Errorf("incr version: got %d, want 2", incr.Version())
	}
	if full2.Version() != 3 {
		t.Errorf("full2 version: got %d, want 3", full2.Version())
	}
}

// ─── Data() immutability ─────────────────────────────────────────────────────

func TestDataImmutability(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	d1 := snap.Data()
	d2 := snap.Data()

	// Independent copies: mutating one must not affect the other.
	d1[0][0] = 0xFF
	if d2[0][0] == 0xFF {
		t.Error("Data() returned shared slice; expected independent deep copies")
	}
}

// ─── Tags ────────────────────────────────────────────────────────────────────

func TestTags(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	snap.SetTag("env", "prod")
	snap.SetTag("build", "42")

	tags1 := snap.Tags()
	if tags1["env"] != "prod" || tags1["build"] != "42" {
		t.Errorf("unexpected tags: %v", tags1)
	}

	// Tags() returns independent copy.
	tags1["env"] = "mutated"
	tags2 := snap.Tags()
	if tags2["env"] != "prod" {
		t.Error("Tags() returned shared map; expected independent deep copy")
	}
}

// ─── CompressedData ───────────────────────────────────────────────────────────

func TestCompressedData_Full(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{10, 20, 30})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	gz := snap.CompressedData()
	if len(gz) == 0 {
		t.Fatal("CompressedData returned empty slice")
	}

	// Verify it's valid gzip.
	r, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		t.Fatalf("CompressedData is not valid gzip: %v", err)
	}
	defer r.Close()
	_, err = io.ReadAll(r)
	if err != nil {
		t.Fatalf("reading CompressedData: %v", err)
	}
}

func TestCompressedData_IncrementalSmallerThanBaseline(t *testing.T) {
	mod := newMod()
	// Write recognizable data that compresses well.
	data := make([]byte, 1000)
	for i := range data {
		data[i] = byte(i % 256)
	}
	writeAt(t, mod, 0, data)

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)

	// Change just a few bytes.
	writeAt(t, mod, 0, []byte{0xFF, 0xFE})

	incr, _ := c.CaptureIncremental(full, mod)

	if len(incr.CompressedData()) >= len(full.CompressedData()) {
		t.Errorf("incremental CompressedData (%d bytes) should be < full (%d bytes)",
			len(incr.CompressedData()), len(full.CompressedData()))
	}
}

// ─── CaptureIncremental ───────────────────────────────────────────────────────

func TestCaptureIncremental_NilBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureIncremental(nil)
	if err == nil || !strings.Contains(err.Error(), "baseline snapshot is nil") {
		t.Fatalf("expected 'baseline snapshot is nil', got %v", err)
	}
}

func TestCaptureIncremental_ModuleCountMismatch(t *testing.T) {
	mod1 := newMod()
	mod2 := newMod()

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod1)

	_, err := c.CaptureIncremental(full, mod1, mod2)
	if err == nil || !strings.Contains(err.Error(), "module count mismatch") {
		t.Fatalf("expected 'module count mismatch', got %v", err)
	}
}

func TestCaptureIncremental_Data(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3, 4})

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)

	writeAt(t, mod, 0, []byte{5, 6, 7, 8})
	incr, err := c.CaptureIncremental(full, mod)
	if err != nil {
		t.Fatalf("CaptureIncremental: %v", err)
	}

	data := incr.Data()
	if data[0][0] != 5 || data[0][1] != 6 || data[0][2] != 7 || data[0][3] != 8 {
		t.Errorf("unexpected incremental data: %v", data[0][:4])
	}
}

func TestCaptureIncremental_IncrementalBaseline(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3})

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)

	writeAt(t, mod, 0, []byte{4, 5, 6})
	incr1, _ := c.CaptureIncremental(full, mod)

	writeAt(t, mod, 0, []byte{7, 8, 9})
	incr2, err := c.CaptureIncremental(incr1, mod)
	if err != nil {
		t.Fatalf("CaptureIncremental with incremental baseline: %v", err)
	}

	data := incr2.Data()
	if data[0][0] != 7 || data[0][1] != 8 || data[0][2] != 9 {
		t.Errorf("unexpected data: %v", data[0][:3])
	}
}

// ─── RestoreSnapshot ─────────────────────────────────────────────────────────

func TestRestoreSnapshot_IncompatibleModule(t *testing.T) {
	mod1 := newMod()
	mod2 := newMod()
	mod3 := newMod()

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod1, mod2)

	err := c.RestoreSnapshot(snap, mod1, mod2, mod3)
	if err == nil || !strings.Contains(err.Error(), "incompatible module") {
		t.Fatalf("expected 'incompatible module', got %v", err)
	}
}

func TestRestoreSnapshot_IdentityMatch(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{0xAA, 0xBB, 0xCC})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	// Modify memory.
	writeAt(t, mod, 0, []byte{0x00, 0x00, 0x00})

	// Restore — mod is the same ref as captured.
	if err := c.RestoreSnapshot(snap, mod); err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}

	got := readAt(t, mod, 0, 3)
	if got[0] != 0xAA || got[1] != 0xBB || got[2] != 0xCC {
		t.Errorf("restored data mismatch: %v", got)
	}
}

func TestRestoreSnapshot_PositionalFallback(t *testing.T) {
	// Source module for capture.
	modA := newMod()
	writeAt(t, modA, 0, []byte{0xA1, 0xA2})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(modA)

	// Different module for restore.
	modB := newMod()
	writeAt(t, modB, 0, []byte{0x00, 0x00})

	// Counts match (1 == 1) so positional fallback applies.
	if err := c.RestoreSnapshot(snap, modB); err != nil {
		t.Fatalf("RestoreSnapshot positional: %v", err)
	}

	got := readAt(t, modB, 0, 2)
	if got[0] != 0xA1 || got[1] != 0xA2 {
		t.Errorf("positional restore mismatch: %v", got)
	}
}

func TestRestoreSnapshot_FewerModulesIdentityOnly(t *testing.T) {
	mod1 := newMod()
	mod2 := newMod()
	writeAt(t, mod1, 0, []byte{0x11})
	writeAt(t, mod2, 0, []byte{0x22})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod1, mod2)

	writeAt(t, mod1, 0, []byte{0x00})
	writeAt(t, mod2, 0, []byte{0x00})

	// Pass only mod1 (fewer than captured). Only identity matching.
	if err := c.RestoreSnapshot(snap, mod1); err != nil {
		t.Fatalf("RestoreSnapshot fewer modules: %v", err)
	}

	// mod1 should be restored.
	got1, _ := mod1.Memory().ReadByte(0)
	if got1 != 0x11 {
		t.Errorf("mod1 not restored: got %x", got1)
	}
	// mod2 should be unchanged (not provided).
	got2, _ := mod2.Memory().ReadByte(0)
	if got2 != 0x00 {
		t.Errorf("mod2 should be unchanged: got %x", got2)
	}
}

func TestRestoreSnapshot_NoMatchSilentSkip(t *testing.T) {
	// Capture from 2 modules (snapCount=2).
	mod1 := newMod()
	mod2 := newMod()
	mod3 := newMod() // a third module not in the snapshot
	writeAt(t, mod1, 0, []byte{0x11})
	writeAt(t, mod2, 0, []byte{0x22})
	writeAt(t, mod3, 0, []byte{0x00})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod1, mod2)

	// mod3 is a different ref; count(1) < snapCount(2) → identity only, no match.
	err := c.RestoreSnapshot(snap, mod3)
	if err != nil {
		t.Fatalf("expected nil error on no match, got %v", err)
	}

	// mod3 should be unchanged.
	got, _ := mod3.Memory().ReadByte(0)
	if got != 0x00 {
		t.Errorf("mod3 should be unchanged: got %x", got)
	}
}

func TestRestoreSnapshot_InsufficientMemory(t *testing.T) {
	// Capture from a 2-page module.
	modBig := newModN(2)
	// Write data to the second page.
	data := make([]byte, 100)
	for i := range data {
		data[i] = byte(i + 1)
	}
	modBig.Memory().Write(pageSize, data)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(modBig)

	// Restore to a 1-page module (too small).
	modSmall := newModN(1)

	err := c.RestoreSnapshot(snap, modSmall)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if snapshot.ErrorCode(err) != "insufficient_memory" {
		t.Errorf("expected error code 'insufficient_memory', got %q (err: %v)", snapshot.ErrorCode(err), err)
	}
}

func TestRestoreSnapshot_FromIncremental(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{10, 20, 30})

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)

	writeAt(t, mod, 0, []byte{40, 50, 60})
	incr, _ := c.CaptureIncremental(full, mod)

	// Overwrite memory.
	writeAt(t, mod, 0, []byte{0, 0, 0})

	// Restore from incremental.
	if err := c.RestoreSnapshot(incr, mod); err != nil {
		t.Fatalf("RestoreSnapshot from incremental: %v", err)
	}

	got := readAt(t, mod, 0, 3)
	if got[0] != 40 || got[1] != 50 || got[2] != 60 {
		t.Errorf("restore from incremental failed: %v", got)
	}
}

// ─── Compare ─────────────────────────────────────────────────────────────────

func TestCompare(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3, 4})

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)

	writeAt(t, mod, 1, []byte{0xFF}) // change offset 1
	writeAt(t, mod, 3, []byte{0xEE}) // change offset 3
	snap2, _ := c.CaptureSnapshot(mod)

	diffs := snap1.Compare(snap2)
	if len(diffs) != 2 {
		t.Fatalf("expected 2 diffs, got %d: %v", len(diffs), diffs)
	}
	if diffs[0].Offset != 1 || diffs[0].OldValue != 2 || diffs[0].NewValue != 0xFF {
		t.Errorf("diff[0] unexpected: %+v", diffs[0])
	}
	if diffs[1].Offset != 3 || diffs[1].OldValue != 4 || diffs[1].NewValue != 0xEE {
		t.Errorf("diff[1] unexpected: %+v", diffs[1])
	}
}

func TestCompare_NoDiff(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)
	snap2, _ := c.CaptureSnapshot(mod)

	diffs := snap1.Compare(snap2)
	if len(diffs) != 0 {
		t.Errorf("expected no diffs for identical memory, got %d", len(diffs))
	}
}

// ─── Summarize ───────────────────────────────────────────────────────────────

func TestSummarize_Full(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	s := snapshot.Summarize(snap)
	if s.TotalModules != 1 {
		t.Errorf("TotalModules: got %d want 1", s.TotalModules)
	}
	if s.TotalBytes != pageSize {
		t.Errorf("TotalBytes: got %d want %d", s.TotalBytes, uint64(pageSize))
	}
	if s.ModifiedBytes != 0 {
		t.Errorf("ModifiedBytes for full: got %d want 0", s.ModifiedBytes)
	}
	if s.Version != 1 {
		t.Errorf("Version: got %d want 1", s.Version)
	}
}

func TestSummarize_Incremental(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)

	// Change 3 bytes.
	writeAt(t, mod, 0, []byte{0xAA, 0xBB, 0xCC})
	incr, _ := c.CaptureIncremental(full, mod)

	s := snapshot.Summarize(incr)
	if s.ModifiedBytes != 3 {
		t.Errorf("ModifiedBytes: got %d want 3", s.ModifiedBytes)
	}
}

// ─── Chain ───────────────────────────────────────────────────────────────────

func TestChain(t *testing.T) {
	mod := newMod()
	c := snapshot.NewCoordinator()

	ch := snapshot.NewChain()
	if ch.Head() != nil {
		t.Error("Head() on empty chain should be nil")
	}
	if ch.Len() != 0 {
		t.Errorf("Len() on empty chain should be 0, got %d", ch.Len())
	}

	snap1, _ := c.CaptureSnapshot(mod)
	snap2, _ := c.CaptureSnapshot(mod)
	ch.Push(snap1)
	ch.Push(snap2)

	if ch.Len() != 2 {
		t.Errorf("Len() = %d, want 2", ch.Len())
	}
	if ch.Head() != snap2 {
		t.Error("Head() should return last pushed snapshot")
	}

	all := ch.Snapshots()
	if len(all) != 2 || all[0] != snap1 || all[1] != snap2 {
		t.Errorf("Snapshots() = %v, want [snap1, snap2]", all)
	}

	// Snapshots() returns copy.
	all[0] = nil
	if ch.Snapshots()[0] == nil {
		t.Error("Snapshots() returned shared slice")
	}
}

// ─── Marshal / Unmarshal ─────────────────────────────────────────────────────

func TestMarshalUnmarshal(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{42, 43, 44})

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)
	snap.SetTag("k", "v")

	encoded, err := snapshot.MarshalSnapshot(snap)
	if err != nil {
		t.Fatalf("MarshalSnapshot: %v", err)
	}

	decoded, err := snapshot.UnmarshalSnapshot(encoded)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}

	if decoded.Version() != snap.Version() {
		t.Errorf("version mismatch: got %d want %d", decoded.Version(), snap.Version())
	}
	tags := decoded.Tags()
	if tags["k"] != "v" {
		t.Errorf("tag mismatch: %v", tags)
	}
	data := decoded.Data()
	if data[0][0] != 42 || data[0][1] != 43 || data[0][2] != 44 {
		t.Errorf("data mismatch: %v", data[0][:3])
	}
}

func TestMarshalUnmarshal_IncrementalDecoded(t *testing.T) {
	mod := newMod()
	writeAt(t, mod, 0, []byte{1, 2, 3})

	c := snapshot.NewCoordinator()
	full, _ := c.CaptureSnapshot(mod)
	writeAt(t, mod, 0, []byte{4, 5, 6})
	incr, _ := c.CaptureIncremental(full, mod)

	// UnmarshalSnapshot of an incremental returns a full snapshot with reconstructed data.
	encoded, _ := snapshot.MarshalSnapshot(incr)
	decoded, err := snapshot.UnmarshalSnapshot(encoded)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}
	data := decoded.Data()
	if data[0][0] != 4 || data[0][1] != 5 || data[0][2] != 6 {
		t.Errorf("decoded incremental data mismatch: %v", data[0][:3])
	}
}

func TestUnmarshalSnapshot_Invalid(t *testing.T) {
	_, err := snapshot.UnmarshalSnapshot([]byte("not json"))
	if err == nil {
		t.Fatal("expected error for invalid data")
	}
}

// ─── Registry ────────────────────────────────────────────────────────────────

func TestRegistry(t *testing.T) {
	c1 := snapshot.NewCoordinator()
	c2 := snapshot.NewCoordinator()

	name := "testcoord-" + t.Name() // unique per test
	snapshot.Register(name, c1)

	got, ok := snapshot.Get(name)
	if !ok || got != c1 {
		t.Errorf("Get: got (%v, %v), want (%v, true)", got, ok, c1)
	}

	// Replace.
	snapshot.Register(name, c2)
	got, ok = snapshot.Get(name)
	if !ok || got != c2 {
		t.Errorf("Get after replace: got (%v, %v), want (%v, true)", got, ok, c2)
	}

	// Unregister.
	snapshot.Unregister(name)
	got, ok = snapshot.Get(name)
	if ok || got != nil {
		t.Errorf("Get after unregister: got (%v, %v), want (nil, false)", got, ok)
	}
}

// ─── Context helpers ─────────────────────────────────────────────────────────

func TestContextHelpers(t *testing.T) {
	c := snapshot.NewCoordinator()
	ctx := context.Background()

	if snapshot.GetCoordinator(ctx) != nil {
		t.Error("expected nil coordinator from bare context")
	}

	ctx2 := snapshot.WithCoordinator(ctx, c)
	if snapshot.GetCoordinator(ctx2) != c {
		t.Error("expected coordinator from enriched context")
	}
}

// ─── Concurrency ─────────────────────────────────────────────────────────────

func TestConcurrentCapture(t *testing.T) {
	const N = 20
	mods := make([]*wazerotest.Module, N)
	for i := 0; i < N; i++ {
		mods[i] = newMod()
	}

	c := snapshot.NewCoordinator()
	var wg sync.WaitGroup
	snaps := make([]snapshot.Snapshot, N)
	for i := 0; i < N; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			snap, err := c.CaptureSnapshot(mods[idx])
			if err != nil {
				t.Errorf("goroutine %d: %v", idx, err)
				return
			}
			snaps[idx] = snap
		}(i)
	}
	wg.Wait()

	// Verify all versions are unique.
	seen := make(map[uint64]bool)
	for i, s := range snaps {
		if s == nil {
			t.Errorf("snaps[%d] is nil", i)
			continue
		}
		if seen[s.Version()] {
			t.Errorf("duplicate version %d", s.Version())
		}
		seen[s.Version()] = true
	}
	if len(seen) != N {
		t.Errorf("expected %d unique versions, got %d", N, len(seen))
	}
}

// ─── experimental.NewSnapshotCoordinator ─────────────────────────────────────

func TestNewCoordinator_StartsAtVersion1(t *testing.T) {
	c := snapshot.NewCoordinator()
	mod := newMod()
	snap, err := c.CaptureSnapshot(mod)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if snap.Version() != 1 {
		t.Errorf("expected first snapshot version 1, got %d", snap.Version())
	}
}
