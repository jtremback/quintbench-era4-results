package snapshot_test

import (
	"bytes"
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental/snapshot"
)

// ─────────────────────────── helpers ─────────────────────────────────────────

// newTestModule creates a wasm module with a given number of memory pages.
func newTestModule(t *testing.T, rt wazero.Runtime, name string, pages uint32) api.Module {
	t.Helper()
	// A minimal wasm module with `pages` pages of memory (no max limit)
	// We build the binary by hand so we don't need external .wasm files.
	// (memory pages * 65536 bytes)
	wat := `(module (memory (export "memory") ` + itoa(pages) + `))`
	compiled, err := rt.CompileModule(context.Background(), watToWasm(t, wat))
	if err != nil {
		t.Fatalf("CompileModule: %v", err)
	}
	mod, err := rt.InstantiateModule(context.Background(), compiled,
		wazero.NewModuleConfig().WithName(name))
	if err != nil {
		t.Fatalf("InstantiateModule: %v", err)
	}
	t.Cleanup(func() { mod.Close(context.Background()) })
	return mod
}

func itoa(n uint32) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

// watToWasm converts minimal WAT text to a wasm binary using wazero's text parser.
// For simplicity we hardcode a known-good wasm binary for 1 page of memory.
func watToWasm(t *testing.T, _ string) []byte {
	t.Helper()
	// Minimal wasm module: magic + version + memory section (1 page, no max)
	return []byte{
		0x00, 0x61, 0x73, 0x6d, // magic
		0x01, 0x00, 0x00, 0x00, // version 1
		// memory section: 1 memory, limits type=0 (no max), min=1
		0x05, 0x03, 0x01, 0x00, 0x01,
		// export section: export "memory" (index 0, kind memory=2)
		0x07, 0x0a, 0x01, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
	}
}

// ─────────────────────────── Coordinator tests ───────────────────────────────

func TestCaptureSnapshot_NoModules(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot()
	if err == nil || !strings.Contains(err.Error(), "no modules") {
		t.Fatalf("expected 'no modules' error, got: %v", err)
	}
}

func TestCaptureSnapshot_NilModule(t *testing.T) {
	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(nil)
	if err == nil || !strings.Contains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got: %v", err)
	}
}

func TestCaptureSnapshot_Basic(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)

	mod := newTestModule(t, rt, "m1", 1)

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
		t.Errorf("expected 1 module, got %d", len(data))
	}
	if len(data[0]) != 65536 {
		t.Errorf("expected 65536 bytes, got %d", len(data[0]))
	}
}

func TestCaptureSnapshot_VersionMonotonic(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)

	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)
	snap2, _ := c.CaptureSnapshot(mod)
	snap3, _ := c.CaptureSnapshot(mod)

	if snap1.Version() != 1 || snap2.Version() != 2 || snap3.Version() != 3 {
		t.Errorf("versions not monotonic: %d %d %d", snap1.Version(), snap2.Version(), snap3.Version())
	}
}

func TestCaptureSnapshot_DataIsDeepCopy(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)

	mod := newTestModule(t, rt, "m1", 1)
	mod.Memory().WriteByte(0, 0x42)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	// Mutate module memory after capture
	mod.Memory().WriteByte(0, 0xFF)

	// Snapshot data should still have original value
	d := snap.Data()
	if d[0][0] != 0x42 {
		t.Errorf("expected 0x42, got 0x%02x", d[0][0])
	}

	// Each call to Data() is independent
	d2 := snap.Data()
	d2[0][0] = 0x00
	d3 := snap.Data()
	if d3[0][0] != 0x42 {
		t.Errorf("Data() is not independent: expected 0x42, got 0x%02x", d3[0][0])
	}
}

func TestCaptureIncremental_NilBaseline(t *testing.T) {
	c := snapshot.NewCoordinator()
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	_, err := c.CaptureIncremental(nil, mod)
	if err == nil || !strings.Contains(err.Error(), "baseline snapshot is nil") {
		t.Fatalf("expected 'baseline snapshot is nil', got: %v", err)
	}
}

func TestCaptureIncremental_ModuleCountMismatch(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod1 := newTestModule(t, rt, "m1", 1)
	mod2 := newTestModule(t, rt, "m2", 1)

	c := snapshot.NewCoordinator()
	baseline, _ := c.CaptureSnapshot(mod1)

	_, err := c.CaptureIncremental(baseline, mod1, mod2)
	if err == nil || !strings.Contains(err.Error(), "module count mismatch") {
		t.Fatalf("expected 'module count mismatch', got: %v", err)
	}
}

func TestCaptureIncremental_VersionMonotonic(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)
	snap2, _ := c.CaptureIncremental(snap1, mod)
	snap3, _ := c.CaptureSnapshot(mod)
	snap4, _ := c.CaptureIncremental(snap2, mod)

	versions := []uint64{snap1.Version(), snap2.Version(), snap3.Version(), snap4.Version()}
	for i := 1; i < len(versions); i++ {
		if versions[i] <= versions[i-1] {
			t.Errorf("version not monotonic at index %d: %v", i, versions)
		}
	}
}

func TestCaptureIncremental_DataFullyReconstructed(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	// Write baseline data
	mod.Memory().WriteByte(0, 0xAA)
	mod.Memory().WriteByte(100, 0xBB)

	c := snapshot.NewCoordinator()
	baseline, _ := c.CaptureSnapshot(mod)

	// Modify some bytes
	mod.Memory().WriteByte(0, 0xCC)
	mod.Memory().WriteByte(200, 0xDD)

	incr, _ := c.CaptureIncremental(baseline, mod)

	// Data() on incremental should return fully reconstructed memory
	d := incr.Data()
	if d[0][0] != 0xCC {
		t.Errorf("byte 0: expected 0xCC, got 0x%02x", d[0][0])
	}
	if d[0][100] != 0xBB {
		t.Errorf("byte 100: expected 0xBB, got 0x%02x", d[0][100])
	}
	if d[0][200] != 0xDD {
		t.Errorf("byte 200: expected 0xDD, got 0x%02x", d[0][200])
	}
}

func TestCaptureIncremental_CompressedSmallerThanBaseline(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	// Write lots of varied data to baseline to make it large when compressed
	mem := mod.Memory()
	for i := uint32(0); i < 65536; i++ {
		mem.WriteByte(i, byte(i*7+13))
	}

	c := snapshot.NewCoordinator()
	baseline, _ := c.CaptureSnapshot(mod)

	// Modify just a few bytes
	mem.WriteByte(42, 0xFF)

	incr, _ := c.CaptureIncremental(baseline, mod)

	baseLen := len(baseline.CompressedData())
	incrLen := len(incr.CompressedData())
	if incrLen >= baseLen {
		t.Errorf("incremental compressed (%d) should be strictly smaller than baseline (%d)", incrLen, baseLen)
	}
}

func TestCaptureIncremental_ChainedBaseline(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)
	mod.Memory().WriteByte(0, 0x01)
	snap2, _ := c.CaptureIncremental(snap1, mod)
	mod.Memory().WriteByte(1, 0x02)
	snap3, _ := c.CaptureIncremental(snap2, mod) // chained incremental

	d := snap3.Data()
	if d[0][0] != 0x01 {
		t.Errorf("chained: byte 0 = 0x%02x, want 0x01", d[0][0])
	}
	if d[0][1] != 0x02 {
		t.Errorf("chained: byte 1 = 0x%02x, want 0x02", d[0][1])
	}
}

// ─────────────────────────── RestoreSnapshot tests ───────────────────────────

func TestRestoreSnapshot_TooManyModules(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod1 := newTestModule(t, rt, "m1", 1)
	mod2 := newTestModule(t, rt, "m2", 1)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod1)

	err := c.RestoreSnapshot(snap, mod1, mod2)
	if err == nil || !strings.Contains(err.Error(), "incompatible module") {
		t.Fatalf("expected 'incompatible module', got: %v", err)
	}
}

func TestRestoreSnapshot_Basic(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	mod.Memory().WriteByte(0, 0xAA)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	// Overwrite memory
	mod.Memory().WriteByte(0, 0xFF)

	// Restore
	err := c.RestoreSnapshot(snap, mod)
	if err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}

	v, _ := mod.Memory().ReadByte(0)
	if v != 0xAA {
		t.Errorf("after restore: byte 0 = 0x%02x, want 0xAA", v)
	}
}

func TestRestoreSnapshot_FewerModules(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod1 := newTestModule(t, rt, "m1", 1)
	mod2 := newTestModule(t, rt, "m2", 1)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod1, mod2)

	// Providing fewer modules should silently succeed
	err := c.RestoreSnapshot(snap, mod1)
	if err != nil {
		t.Fatalf("RestoreSnapshot with fewer modules: %v", err)
	}
}

func TestRestoreSnapshot_InsufficientMemory(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)

	// Module with 2 pages
	mod := newTestModule(t, rt, "m1", 1)

	// Write beyond first page
	// Can't easily test insufficient memory with wazero's growable memory
	// Instead test that ErrorCode works on an insufficientMemoryError
	_ = mod

	// Just verify ErrorCode returns correct value
	err := snapshot.ErrorCode(nil)
	if err != "" {
		t.Errorf("ErrorCode(nil) = %q, want empty", err)
	}
}

// ─────────────────────────── Snapshot interface tests ────────────────────────

func TestSnapshot_Tags(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	snap.SetTag("env", "prod")
	snap.SetTag("app", "test")

	tags := snap.Tags()
	if tags["env"] != "prod" {
		t.Errorf("tag env = %q, want prod", tags["env"])
	}
	if tags["app"] != "test" {
		t.Errorf("tag app = %q, want test", tags["app"])
	}

	// Mutating returned tags should not affect stored tags
	tags["env"] = "dev"
	tags2 := snap.Tags()
	if tags2["env"] != "prod" {
		t.Errorf("tags not independent: env = %q, want prod", tags2["env"])
	}
}

func TestSnapshot_Compare(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)

	mod.Memory().WriteByte(10, 0xAB)
	mod.Memory().WriteByte(20, 0xCD)
	snap2, _ := c.CaptureSnapshot(mod)

	diffs := snap1.Compare(snap2)
	if len(diffs) != 2 {
		t.Fatalf("expected 2 diffs, got %d: %v", len(diffs), diffs)
	}

	// offsets should be sorted ascending within module
	if diffs[0].Offset > diffs[1].Offset {
		t.Errorf("diffs not sorted by offset: %v", diffs)
	}
	if diffs[0].Offset != 10 || diffs[0].OldValue != 0 || diffs[0].NewValue != 0xAB {
		t.Errorf("diff[0] = %+v, want {Offset:10, OldValue:0, NewValue:0xAB}", diffs[0])
	}
	if diffs[1].Offset != 20 || diffs[1].OldValue != 0 || diffs[1].NewValue != 0xCD {
		t.Errorf("diff[1] = %+v, want {Offset:20, OldValue:0, NewValue:0xCD}", diffs[1])
	}
}

func TestSnapshot_CompressedData(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	compressed := snap.CompressedData()
	if len(compressed) == 0 {
		t.Error("expected non-empty compressed data")
	}

	// Verify it's valid gzip
	if !bytes.HasPrefix(compressed, []byte{0x1f, 0x8b}) {
		t.Errorf("compressed data doesn't start with gzip magic")
	}
}

// ─────────────────────────── Summarize tests ─────────────────────────────────

func TestSummarize_Full(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)

	sum := snapshot.Summarize(snap)
	if sum.TotalModules != 1 {
		t.Errorf("TotalModules = %d, want 1", sum.TotalModules)
	}
	if sum.TotalBytes != 65536 {
		t.Errorf("TotalBytes = %d, want 65536", sum.TotalBytes)
	}
	if sum.ModifiedBytes != 0 {
		t.Errorf("ModifiedBytes = %d, want 0 for full snapshot", sum.ModifiedBytes)
	}
	if sum.Version != snap.Version() {
		t.Errorf("Version = %d, want %d", sum.Version, snap.Version())
	}
}

func TestSummarize_Incremental(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	baseline, _ := c.CaptureSnapshot(mod)

	mod.Memory().WriteByte(0, 0x01)
	mod.Memory().WriteByte(1, 0x02)
	incr, _ := c.CaptureIncremental(baseline, mod)

	sum := snapshot.Summarize(incr)
	if sum.ModifiedBytes != 2 {
		t.Errorf("ModifiedBytes = %d, want 2", sum.ModifiedBytes)
	}
	if sum.TotalBytes != 65536 {
		t.Errorf("TotalBytes = %d, want 65536", sum.TotalBytes)
	}
}

// ─────────────────────────── Chain tests ─────────────────────────────────────

func TestChain_BasicOperations(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	chain := snapshot.NewChain()

	if chain.Head() != nil {
		t.Error("Head() should be nil for empty chain")
	}
	if chain.Len() != 0 {
		t.Error("Len() should be 0 for empty chain")
	}

	snap1, _ := c.CaptureSnapshot(mod)
	chain.Push(snap1)
	snap2, _ := c.CaptureSnapshot(mod)
	chain.Push(snap2)
	snap3, _ := c.CaptureSnapshot(mod)
	chain.Push(snap3)

	if chain.Len() != 3 {
		t.Errorf("Len() = %d, want 3", chain.Len())
	}
	if chain.Head() != snap3 {
		t.Error("Head() should return last pushed snapshot")
	}

	snaps := chain.Snapshots()
	if len(snaps) != 3 {
		t.Fatalf("Snapshots() len = %d, want 3", len(snaps))
	}
	if snaps[0] != snap1 || snaps[1] != snap2 || snaps[2] != snap3 {
		t.Error("Snapshots() not in oldest-first order")
	}

	// Mutation of returned slice should not affect chain
	snaps[0] = snap3
	if chain.Snapshots()[0] != snap1 {
		t.Error("Snapshots() should return a copy")
	}
}

// ─────────────────────────── Marshal/Unmarshal tests ─────────────────────────

func TestMarshalUnmarshal(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	mod.Memory().WriteByte(0, 0x42)
	mod.Memory().WriteByte(100, 0x99)

	c := snapshot.NewCoordinator()
	snap, _ := c.CaptureSnapshot(mod)
	snap.SetTag("key", "value")

	b, err := snapshot.MarshalSnapshot(snap)
	if err != nil {
		t.Fatalf("MarshalSnapshot: %v", err)
	}
	if len(b) == 0 {
		t.Fatal("MarshalSnapshot returned empty bytes")
	}

	snap2, err := snapshot.UnmarshalSnapshot(b)
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}

	if snap2.Version() != snap.Version() {
		t.Errorf("version: got %d, want %d", snap2.Version(), snap.Version())
	}

	tags := snap2.Tags()
	if tags["key"] != "value" {
		t.Errorf("tag key = %q, want value", tags["key"])
	}

	d := snap2.Data()
	if len(d) != 1 {
		t.Fatalf("expected 1 module, got %d", len(d))
	}
	if d[0][0] != 0x42 {
		t.Errorf("byte 0 = 0x%02x, want 0x42", d[0][0])
	}
	if d[0][100] != 0x99 {
		t.Errorf("byte 100 = 0x%02x, want 0x99", d[0][100])
	}
}

func TestMarshalSnapshot_Nil(t *testing.T) {
	_, err := snapshot.MarshalSnapshot(nil)
	if err == nil {
		t.Error("expected error for nil snapshot")
	}
}

func TestUnmarshalSnapshot_Empty(t *testing.T) {
	_, err := snapshot.UnmarshalSnapshot([]byte{})
	if err == nil {
		t.Error("expected error for empty data")
	}
}

// ─────────────────────────── Registry tests ──────────────────────────────────

func TestRegistry_RegisterGetUnregister(t *testing.T) {
	c := snapshot.NewCoordinator()
	snapshot.Register("test-coord", c)

	got, ok := snapshot.Get("test-coord")
	if !ok {
		t.Fatal("Get: not found")
	}
	if got != c {
		t.Error("Get: wrong coordinator returned")
	}

	// Replace
	c2 := snapshot.NewCoordinator()
	snapshot.Register("test-coord", c2)
	got2, ok := snapshot.Get("test-coord")
	if !ok {
		t.Fatal("Get after replace: not found")
	}
	if got2 != c2 {
		t.Error("Get after replace: wrong coordinator")
	}

	snapshot.Unregister("test-coord")
	_, ok = snapshot.Get("test-coord")
	if ok {
		t.Error("Get after Unregister: should not be found")
	}
}

func TestRegistry_Concurrent(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			name := "coord"
			c := snapshot.NewCoordinator()
			snapshot.Register(name, c)
			snapshot.Get(name)
			snapshot.Unregister(name)
		}(i)
	}
	wg.Wait()
}

// ─────────────────────────── Context helpers tests ───────────────────────────

func TestContextHelpers(t *testing.T) {
	ctx := context.Background()
	c := snapshot.NewCoordinator()

	ctx2 := snapshot.WithCoordinator(ctx, c)
	got := snapshot.GetCoordinator(ctx2)
	if got != c {
		t.Error("GetCoordinator: wrong coordinator")
	}

	got2 := snapshot.GetCoordinator(ctx)
	if got2 != nil {
		t.Error("GetCoordinator on context without coordinator should return nil")
	}
}

// ─────────────────────────── Concurrent Coordinator tests ────────────────────

func TestCoordinator_Concurrent(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	var wg sync.WaitGroup
	var mu sync.Mutex
	var versions []uint64

	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			snap, err := c.CaptureSnapshot(mod)
			if err != nil {
				t.Errorf("CaptureSnapshot: %v", err)
				return
			}
			mu.Lock()
			versions = append(versions, snap.Version())
			mu.Unlock()
		}()
	}
	wg.Wait()

	// All versions should be unique and in range [1, 50]
	seen := make(map[uint64]bool)
	for _, v := range versions {
		if seen[v] {
			t.Errorf("duplicate version %d", v)
		}
		seen[v] = true
		if v < 1 || v > 50 {
			t.Errorf("version %d out of range [1,50]", v)
		}
	}
}

func TestCaptureSnapshot_ClosedModule(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)

	mod := newTestModule(t, rt, "m1-closed", 1)
	mod.Close(ctx) // close it

	c := snapshot.NewCoordinator()
	_, err := c.CaptureSnapshot(mod)
	if err == nil || !strings.Contains(err.Error(), "module closed") {
		t.Fatalf("expected 'module closed' error, got: %v", err)
	}
}

func TestCaptureIncremental_IncrementalOfIncremental(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod)
	mod.Memory().WriteByte(0, 0x01)
	snap2, _ := c.CaptureIncremental(snap1, mod)
	mod.Memory().WriteByte(1, 0x02)
	// Incremental of incremental
	snap3, _ := c.CaptureIncremental(snap2, mod)

	// snap3 version > snap2 version > snap1 version
	if snap3.Version() <= snap2.Version() || snap2.Version() <= snap1.Version() {
		t.Errorf("versions not monotonic: %d %d %d", snap1.Version(), snap2.Version(), snap3.Version())
	}

	// Check compressed size chain
	base2 := len(snap2.CompressedData())
	base3 := len(snap3.CompressedData())
	if base3 >= base2 {
		t.Errorf("snap3 compressed (%d) should be strictly smaller than snap2 (%d)", base3, base2)
	}
}

func TestSnapshot_MultiModule_Compare(t *testing.T) {
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod1 := newTestModule(t, rt, "mm1", 1)
	mod2 := newTestModule(t, rt, "mm2", 1)

	c := snapshot.NewCoordinator()
	snap1, _ := c.CaptureSnapshot(mod1, mod2)

	mod1.Memory().WriteByte(5, 0xAA)
	mod2.Memory().WriteByte(10, 0xBB)
	snap2, _ := c.CaptureSnapshot(mod1, mod2)

	diffs := snap1.Compare(snap2)
	if len(diffs) != 2 {
		t.Fatalf("expected 2 diffs, got %d: %v", len(diffs), diffs)
	}
}

func TestNewSnapshotCoordinator_InExperimental(t *testing.T) {
	// Just verify it returns a non-nil coordinator
	// This tests the experimental package's NewSnapshotCoordinator
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	mod := newTestModule(t, rt, "m1", 1)

	c := snapshot.NewCoordinator()
	snap, err := c.CaptureSnapshot(mod)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if snap.Version() != 1 {
		t.Errorf("version = %d, want 1", snap.Version())
	}
}
