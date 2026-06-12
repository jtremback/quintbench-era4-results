package snapshot

import (
	"context"
	"sync"

	"github.com/tetratelabs/wazero/api"
)

// Coordinator manages versioned, multi-module WebAssembly memory snapshots.
// All methods are safe for concurrent use.
type Coordinator struct {
	mu          sync.Mutex
	nextVersion uint64
}

// NewCoordinator creates a new Coordinator whose version counter starts at 1.
func NewCoordinator() *Coordinator {
	return &Coordinator{nextVersion: 1}
}

// CaptureSnapshot captures the current memory state of each module and returns
// a full Snapshot.
//
// Errors:
//   - contains "no modules" when modules is empty.
//   - contains "module closed" when any module is nil or IsClosed() == true.
func (c *Coordinator) CaptureSnapshot(modules ...api.Module) (Snapshot, error) {
	if len(modules) == 0 {
		return nil, errorf("no modules")
	}
	for _, m := range modules {
		if m == nil || m.IsClosed() {
			return nil, errorf("module closed")
		}
	}

	data := make([][]byte, len(modules))
	for i, m := range modules {
		data[i] = readMemory(m)
	}

	c.mu.Lock()
	ver := c.nextVersion
	c.nextVersion++
	c.mu.Unlock()

	snap := &coordinatorFullSnapshot{
		fullSnapshot: newFullSnapshot(data, ver),
		mods:         append([]api.Module(nil), modules...),
	}
	return snap, nil
}

// CaptureIncremental captures memory changes relative to baseline and returns
// an incremental Snapshot whose CompressedData() is strictly smaller than
// baseline.CompressedData().
//
// Errors:
//   - contains "baseline snapshot is nil" when baseline is nil.
//   - contains "module count mismatch" when len(modules) differs from baseline module count.
func (c *Coordinator) CaptureIncremental(baseline Snapshot, modules ...api.Module) (Snapshot, error) {
	if baseline == nil {
		return nil, errorf("baseline snapshot is nil")
	}
	baseData := baseline.Data()
	if len(modules) != len(baseData) {
		return nil, errorf("module count mismatch")
	}
	for _, m := range modules {
		if m == nil || m.IsClosed() {
			return nil, errorf("module closed")
		}
	}

	currentData := make([][]byte, len(modules))
	for i, m := range modules {
		currentData[i] = readMemory(m)
	}

	delta := buildDelta(currentData, baseData)

	c.mu.Lock()
	ver := c.nextVersion
	c.nextVersion++
	c.mu.Unlock()

	snap := &coordinatorIncrementalSnapshot{
		incrementalSnapshot: newIncrementalSnapshot(baseline, delta, ver),
		mods:                append([]api.Module(nil), modules...),
	}
	return snap, nil
}

// RestoreSnapshot writes snapshot memory back into the provided modules.
//
// Matching strategy:
//  1. Try reference identity (same pointer as captured) for each provided module.
//  2. When len(modules) == snapshot module count, fall back to positional order
//     for any module that was not matched by identity.
//
// When fewer modules are provided than were captured, only identity matching is
// used; unmatched modules are silently skipped, and nil is returned even when
// nothing was restored.
//
// Errors:
//   - "incompatible module" when more modules are provided than were captured.
//   - ErrorCode "insufficient_memory" when a target's memory is too small.
func (c *Coordinator) RestoreSnapshot(snap Snapshot, modules ...api.Module) error {
	if snap == nil {
		return errorf("snapshot is nil")
	}
	snapData := snap.Data()
	snapLen := len(snapData)

	if len(modules) > snapLen {
		return errorf("incompatible module")
	}

	usePositional := len(modules) == snapLen

	// Retrieve originally-captured modules for identity matching.
	type capturedModuler interface {
		capturedModules() []api.Module
	}
	var captured []api.Module
	if cm, ok := snap.(capturedModuler); ok {
		captured = cm.capturedModules()
	}

	// Build identity lookup: captured module → snapshot index.
	identityMap := make(map[api.Module]int, len(captured))
	for i, m := range captured {
		if m != nil {
			identityMap[m] = i
		}
	}

	for j, mod := range modules {
		if mod == nil || mod.IsClosed() {
			continue
		}

		// 1. Try identity match.
		idx, found := identityMap[mod]

		// 2. Positional fallback when counts are equal.
		if !found && usePositional {
			idx = j
			found = true
		}

		if !found || idx >= snapLen {
			continue
		}

		data := snapData[idx]
		mem := mod.Memory()
		if mem == nil {
			continue
		}
		if uint32(len(data)) > mem.Size() {
			return codedError("insufficient_memory",
				"module memory too small: need %d bytes, have %d",
				len(data), mem.Size())
		}
		if len(data) > 0 {
			if !mem.Write(0, data) {
				return codedError("insufficient_memory",
					"failed to write memory for module")
			}
		}
	}
	return nil
}

// ---------------------------------------------------------------------------
// Snapshot wrappers that remember captured api.Module references
// ---------------------------------------------------------------------------

// coordinatorFullSnapshot wraps fullSnapshot and stores captured module refs.
type coordinatorFullSnapshot struct {
	*fullSnapshot
	mods []api.Module
}

func (s *coordinatorFullSnapshot) capturedModules() []api.Module { return s.mods }

// coordinatorIncrementalSnapshot wraps incrementalSnapshot and stores refs.
type coordinatorIncrementalSnapshot struct {
	*incrementalSnapshot
	mods []api.Module
}

func (s *coordinatorIncrementalSnapshot) capturedModules() []api.Module { return s.mods }

// readMemory reads all bytes from a module's default memory and returns a copy.
// Returns nil if the module has no memory.
func readMemory(m api.Module) []byte {
	mem := m.Memory()
	if mem == nil {
		return nil
	}
	size := mem.Size()
	if size == 0 {
		return []byte{}
	}
	data, ok := mem.Read(0, size)
	if !ok {
		return []byte{}
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	return cp
}

// ---------------------------------------------------------------------------
// Global named Coordinator registry
// ---------------------------------------------------------------------------

var (
	globalRegistry   = map[string]*Coordinator{}
	globalRegistryMu sync.RWMutex
)

// Register adds (or replaces) a named Coordinator in the global registry.
// It is safe for concurrent use.
func Register(name string, coord *Coordinator) {
	globalRegistryMu.Lock()
	defer globalRegistryMu.Unlock()
	globalRegistry[name] = coord
}

// Get retrieves a named Coordinator from the global registry.
// It is safe for concurrent use.
func Get(name string) (*Coordinator, bool) {
	globalRegistryMu.RLock()
	defer globalRegistryMu.RUnlock()
	coord, ok := globalRegistry[name]
	return coord, ok
}

// Unregister removes a named Coordinator from the global registry.
// It is safe for concurrent use.
func Unregister(name string) {
	globalRegistryMu.Lock()
	defer globalRegistryMu.Unlock()
	delete(globalRegistry, name)
}

// ---------------------------------------------------------------------------
// Context helpers
// ---------------------------------------------------------------------------

type coordinatorContextKey struct{}

// WithCoordinator stores c in ctx and returns the derived context.
func WithCoordinator(ctx context.Context, coord *Coordinator) context.Context {
	return context.WithValue(ctx, coordinatorContextKey{}, coord)
}

// GetCoordinator retrieves the Coordinator stored by WithCoordinator.
// Returns nil when none is present.
func GetCoordinator(ctx context.Context) *Coordinator {
	coord, _ := ctx.Value(coordinatorContextKey{}).(*Coordinator)
	return coord
}
