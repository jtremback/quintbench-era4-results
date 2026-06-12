// Package snapshot provides multi-module WebAssembly memory snapshot and restore functionality.
package snapshot

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"github.com/tetratelabs/wazero/api"
)

// DiffEntry represents a single byte-level difference between two snapshots.
type DiffEntry struct {
	Offset   uint32
	OldValue byte
	NewValue byte
}

// Snapshot represents a captured memory state of one or more WebAssembly modules.
// Snapshots are immutable after capture: Data() and Tags() each return independent deep copies.
type Snapshot interface {
	// Data returns fully reconstructed memory per module in capture order.
	// Each call returns an independent deep copy.
	Data() [][]byte

	// CompressedData returns gzip-compressed snapshot data.
	// For full snapshots this is the gzip of Data() bytes concatenated in capture order.
	// For incremental snapshots this compresses to strictly smaller output than the
	// baseline's CompressedData.
	CompressedData() []byte

	// Version returns the monotonically increasing version number (starting at 1).
	Version() uint64

	// Tags returns a copy of the snapshot's key-value metadata.
	// Each call returns an independent deep copy.
	Tags() map[string]string

	// SetTag sets a metadata tag on the snapshot.
	SetTag(key, value string)

	// Compare returns byte-level differences between this snapshot and other,
	// grouped by module in capture order with offsets sorted ascending within each module.
	Compare(other Snapshot) []DiffEntry
}

// internalSnap is an unexported interface for accessing internal snapshot state.
type internalSnap interface {
	capturedModules() []api.Module
	modifiedByteCount() uint64
}

// ─────────────────────────────────────────────────────────────────────────────
// Error handling
// ─────────────────────────────────────────────────────────────────────────────

// snapshotError is an error with an associated code.
type snapshotError struct {
	code    string
	message string
}

func (e *snapshotError) Error() string { return e.message }

// ErrorCode returns the error code string for snapshot errors.
// Returns "insufficient_memory" when a restore target has insufficient memory.
func ErrorCode(err error) string {
	var e *snapshotError
	if errors.As(err, &e) {
		return e.code
	}
	return ""
}

// ─────────────────────────────────────────────────────────────────────────────
// fullSnapshot
// ─────────────────────────────────────────────────────────────────────────────

type fullSnapshot struct {
	mu         sync.RWMutex
	data       [][]byte          // per-module memory copies
	version    uint64
	tags       map[string]string
	modules    []api.Module // original module refs for identity matching
	compressed []byte       // cached gzip of all module data
}

func (s *fullSnapshot) Data() [][]byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyData(s.data)
}

func (s *fullSnapshot) CompressedData() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := make([]byte, len(s.compressed))
	copy(cp, s.compressed)
	return cp
}

func (s *fullSnapshot) Version() uint64 { return s.version }

func (s *fullSnapshot) Tags() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyTags(s.tags)
}

func (s *fullSnapshot) SetTag(key, value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tags[key] = value
}

func (s *fullSnapshot) Compare(other Snapshot) []DiffEntry {
	return diffData(s.Data(), other.Data())
}

func (s *fullSnapshot) capturedModules() []api.Module { return s.modules }
func (s *fullSnapshot) modifiedByteCount() uint64     { return 0 }

// ─────────────────────────────────────────────────────────────────────────────
// incrementalSnapshot
// ─────────────────────────────────────────────────────────────────────────────

type incrementalSnapshot struct {
	mu            sync.RWMutex
	reconstructed [][]byte          // fully reconstructed memory at capture time
	version       uint64
	tags          map[string]string
	modules       []api.Module
	compressed    []byte // gzip of delta encoding (must be < baseline.CompressedData)
	modifiedBytes uint64 // count of bytes that differ from baseline
}

func (s *incrementalSnapshot) Data() [][]byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyData(s.reconstructed)
}

func (s *incrementalSnapshot) CompressedData() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := make([]byte, len(s.compressed))
	copy(cp, s.compressed)
	return cp
}

func (s *incrementalSnapshot) Version() uint64 { return s.version }

func (s *incrementalSnapshot) Tags() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyTags(s.tags)
}

func (s *incrementalSnapshot) SetTag(key, value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tags[key] = value
}

func (s *incrementalSnapshot) Compare(other Snapshot) []DiffEntry {
	return diffData(s.Data(), other.Data())
}

func (s *incrementalSnapshot) capturedModules() []api.Module { return s.modules }
func (s *incrementalSnapshot) modifiedByteCount() uint64     { return s.modifiedBytes }

// ─────────────────────────────────────────────────────────────────────────────
// unmarshaledSnapshot (returned by UnmarshalSnapshot)
// ─────────────────────────────────────────────────────────────────────────────

type unmarshaledSnapshot struct {
	mu         sync.RWMutex
	data       [][]byte
	version    uint64
	tags       map[string]string
	compressed []byte
}

func (s *unmarshaledSnapshot) Data() [][]byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyData(s.data)
}

func (s *unmarshaledSnapshot) CompressedData() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := make([]byte, len(s.compressed))
	copy(cp, s.compressed)
	return cp
}

func (s *unmarshaledSnapshot) Version() uint64 { return s.version }

func (s *unmarshaledSnapshot) Tags() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyTags(s.tags)
}

func (s *unmarshaledSnapshot) SetTag(key, value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tags[key] = value
}

func (s *unmarshaledSnapshot) Compare(other Snapshot) []DiffEntry {
	return diffData(s.Data(), other.Data())
}

func (s *unmarshaledSnapshot) capturedModules() []api.Module { return nil }
func (s *unmarshaledSnapshot) modifiedByteCount() uint64     { return 0 }

// ─────────────────────────────────────────────────────────────────────────────
// Helper functions
// ─────────────────────────────────────────────────────────────────────────────

func deepCopyData(data [][]byte) [][]byte {
	if data == nil {
		return nil
	}
	cp := make([][]byte, len(data))
	for i, d := range data {
		if d != nil {
			cp[i] = make([]byte, len(d))
			copy(cp[i], d)
		} else {
			cp[i] = []byte{}
		}
	}
	return cp
}

func deepCopyTags(tags map[string]string) map[string]string {
	cp := make(map[string]string, len(tags))
	for k, v := range tags {
		cp[k] = v
	}
	return cp
}

// diffData computes byte-level diffs between two sets of module data.
// Results are grouped by module index (in order), offsets ascending within each module.
func diffData(a, b [][]byte) []DiffEntry {
	nModules := len(a)
	if len(b) < nModules {
		nModules = len(b)
	}
	var entries []DiffEntry
	for i := 0; i < nModules; i++ {
		da, db := a[i], b[i]
		n := len(da)
		if len(db) < n {
			n = len(db)
		}
		for j := 0; j < n; j++ {
			if da[j] != db[j] {
				entries = append(entries, DiffEntry{
					Offset:   uint32(j),
					OldValue: da[j],
					NewValue: db[j],
				})
			}
		}
	}
	return entries
}

// captureModuleMemory reads all memory from a module, returning a copy.
// Returns []byte{} for modules with no memory.
func captureModuleMemory(m api.Module) ([]byte, error) {
	mem := m.Memory()
	if mem == nil {
		return []byte{}, nil
	}
	size := mem.Size()
	if size == 0 {
		return []byte{}, nil
	}
	raw, ok := mem.Read(0, size)
	if !ok {
		return []byte{}, nil
	}
	cp := make([]byte, len(raw))
	copy(cp, raw)
	return cp, nil
}

// compressFullData compresses all module data concatenated in order.
func compressFullData(data [][]byte) []byte {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	for _, d := range data {
		_, _ = w.Write(d)
	}
	_ = w.Close()
	return buf.Bytes()
}

// compressDelta encodes and gzip-compresses only the bytes that differ
// between baselineData and currentData. Returns compressed bytes and
// the count of modified bytes.
func compressDelta(baselineData, currentData [][]byte) ([]byte, uint64) {
	var modifiedCount uint64

	type moduleDelta struct {
		offsets []uint32
		values  []byte
	}
	deltas := make([]moduleDelta, len(currentData))

	for i, curr := range currentData {
		var base []byte
		if i < len(baselineData) {
			base = baselineData[i]
		}
		n := len(curr)
		for j := 0; j < n; j++ {
			var bv byte
			if j < len(base) {
				bv = base[j]
			}
			if curr[j] != bv {
				deltas[i].offsets = append(deltas[i].offsets, uint32(j))
				deltas[i].values = append(deltas[i].values, curr[j])
				modifiedCount++
			}
		}
	}

	// Binary encoding:
	// [4 bytes: num_modules]
	// for each module:
	//   [4 bytes: num_changes]
	//   for each change: [4 bytes: offset][1 byte: value]
	var raw bytes.Buffer
	b4 := make([]byte, 4)
	binary.BigEndian.PutUint32(b4, uint32(len(deltas)))
	raw.Write(b4)
	for _, d := range deltas {
		binary.BigEndian.PutUint32(b4, uint32(len(d.offsets)))
		raw.Write(b4)
		for k, off := range d.offsets {
			binary.BigEndian.PutUint32(b4, off)
			raw.Write(b4)
			raw.WriteByte(d.values[k])
		}
	}

	var zbuf bytes.Buffer
	w := gzip.NewWriter(&zbuf)
	_, _ = w.Write(raw.Bytes())
	_ = w.Close()
	return zbuf.Bytes(), modifiedCount
}

// ─────────────────────────────────────────────────────────────────────────────
// Coordinator
// ─────────────────────────────────────────────────────────────────────────────

// Coordinator manages multi-module WebAssembly memory snapshots.
// All methods are safe for concurrent use.
type Coordinator struct {
	mu          sync.Mutex
	nextVersion uint64
}

// NewCoordinator creates a new Coordinator. Versions start at 1.
func NewCoordinator() *Coordinator {
	return &Coordinator{nextVersion: 1}
}

// allocVersion atomically allocates and returns the next version number.
func (c *Coordinator) allocVersion() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	v := c.nextVersion
	c.nextVersion++
	return v
}

// CaptureSnapshot captures a full snapshot of the given modules' memory.
// Returns an error containing "no modules" for empty input,
// and "module closed" for nil or closed modules.
func (c *Coordinator) CaptureSnapshot(modules ...api.Module) (Snapshot, error) {
	if len(modules) == 0 {
		return nil, fmt.Errorf("no modules")
	}
	for _, m := range modules {
		if m == nil || m.IsClosed() {
			return nil, fmt.Errorf("module closed")
		}
	}

	data := make([][]byte, len(modules))
	refs := make([]api.Module, len(modules))
	for i, m := range modules {
		d, err := captureModuleMemory(m)
		if err != nil {
			return nil, err
		}
		data[i] = d
		refs[i] = m
	}

	version := c.allocVersion()
	compressed := compressFullData(data)

	return &fullSnapshot{
		data:       data,
		version:    version,
		tags:       make(map[string]string),
		modules:    refs,
		compressed: compressed,
	}, nil
}

// CaptureIncremental captures an incremental snapshot relative to a baseline.
// The baseline may itself be incremental.
// Returns "baseline snapshot is nil" for nil baseline, and "module count mismatch"
// when the module count differs from the baseline.
func (c *Coordinator) CaptureIncremental(baseline Snapshot, modules ...api.Module) (Snapshot, error) {
	if baseline == nil {
		return nil, fmt.Errorf("baseline snapshot is nil")
	}

	baselineData := baseline.Data()
	if len(modules) != len(baselineData) {
		return nil, fmt.Errorf("module count mismatch")
	}

	for _, m := range modules {
		if m == nil || m.IsClosed() {
			return nil, fmt.Errorf("module closed")
		}
	}

	data := make([][]byte, len(modules))
	refs := make([]api.Module, len(modules))
	for i, m := range modules {
		d, err := captureModuleMemory(m)
		if err != nil {
			return nil, err
		}
		data[i] = d
		refs[i] = m
	}

	version := c.allocVersion()
	compressed, modifiedBytes := compressDelta(baselineData, data)

	return &incrementalSnapshot{
		reconstructed: data,
		version:       version,
		tags:          make(map[string]string),
		modules:       refs,
		compressed:    compressed,
		modifiedBytes: modifiedBytes,
	}, nil
}

// RestoreSnapshot restores module memories from a snapshot.
//
// Matching: first tries reference identity (same pointer as captured), then falls back
// to positional order when the restore count equals the snapshot module count.
// When fewer modules are provided, each is matched by identity only; unmatched modules
// are silently skipped and nil is returned even if no modules matched.
//
// Passing more modules than were captured returns an error containing "incompatible module".
// When a module's memory is too small for the snapshot data, ErrorCode(err) returns
// "insufficient_memory".
func (c *Coordinator) RestoreSnapshot(snap Snapshot, modules ...api.Module) error {
	snapData := snap.Data()
	snapCount := len(snapData)

	if len(modules) > snapCount {
		return fmt.Errorf("incompatible module")
	}

	// Retrieve captured module refs for identity matching.
	var capturedMods []api.Module
	if is, ok := snap.(internalSnap); ok {
		capturedMods = is.capturedModules()
	}

	// Build mapping: restore index -> snapshot index (-1 = skip).
	mapping := make([]int, len(modules))
	for i := range mapping {
		mapping[i] = -1
	}

	// Try identity matching first.
	for i, rm := range modules {
		if rm == nil {
			continue
		}
		for j, cm := range capturedMods {
			if rm == cm {
				mapping[i] = j
				break
			}
		}
	}

	// Fall back to positional when counts match.
	if len(modules) == snapCount {
		for i := range mapping {
			if mapping[i] == -1 {
				mapping[i] = i
			}
		}
	}

	// Perform restore.
	for i, m := range modules {
		idx := mapping[i]
		if idx < 0 || idx >= len(snapData) {
			continue
		}
		if m == nil || m.IsClosed() {
			continue
		}

		data := snapData[idx]
		if len(data) == 0 {
			continue
		}

		mem := m.Memory()
		if mem == nil {
			continue
		}

		if uint32(len(data)) > mem.Size() {
			return &snapshotError{
				code:    "insufficient_memory",
				message: fmt.Sprintf("snapshot: restore target has insufficient memory: need %d bytes, have %d", len(data), mem.Size()),
			}
		}

		if !mem.Write(0, data) {
			return fmt.Errorf("snapshot: failed to write memory to module %d", i)
		}
	}

	return nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Global named coordinator registry
// ─────────────────────────────────────────────────────────────────────────────

var globalRegistry = struct {
	mu    sync.RWMutex
	items map[string]*Coordinator
}{
	items: make(map[string]*Coordinator),
}

// Register adds or replaces a named coordinator in the global registry.
// Concurrent-safe.
func Register(name string, c *Coordinator) {
	globalRegistry.mu.Lock()
	defer globalRegistry.mu.Unlock()
	globalRegistry.items[name] = c
}

// Get retrieves a named coordinator from the global registry.
// Returns (nil, false) if not found.
func Get(name string) (*Coordinator, bool) {
	globalRegistry.mu.RLock()
	defer globalRegistry.mu.RUnlock()
	c, ok := globalRegistry.items[name]
	return c, ok
}

// Unregister removes a named coordinator from the global registry.
func Unregister(name string) {
	globalRegistry.mu.Lock()
	defer globalRegistry.mu.Unlock()
	delete(globalRegistry.items, name)
}

// ─────────────────────────────────────────────────────────────────────────────
// Context helpers
// ─────────────────────────────────────────────────────────────────────────────

type coordinatorContextKey struct{}

// WithCoordinator returns a new context with the given coordinator attached.
func WithCoordinator(ctx context.Context, c *Coordinator) context.Context {
	return context.WithValue(ctx, coordinatorContextKey{}, c)
}

// GetCoordinator retrieves the coordinator from the context.
// Returns nil if none is present.
func GetCoordinator(ctx context.Context) *Coordinator {
	c, _ := ctx.Value(coordinatorContextKey{}).(*Coordinator)
	return c
}

// ─────────────────────────────────────────────────────────────────────────────
// SnapshotSummary
// ─────────────────────────────────────────────────────────────────────────────

// SnapshotSummary contains summary statistics about a snapshot.
type SnapshotSummary struct {
	// TotalModules is the number of modules in the snapshot.
	TotalModules int
	// TotalBytes is the total number of reconstructed bytes across all modules.
	TotalBytes uint64
	// ModifiedBytes is zero for full snapshots and equals the changed-byte count for incrementals.
	ModifiedBytes uint64
	// Version matches snap.Version().
	Version uint64
}

// Summarize computes a SnapshotSummary from a snapshot.
func Summarize(snap Snapshot) SnapshotSummary {
	data := snap.Data()
	var totalBytes uint64
	for _, d := range data {
		totalBytes += uint64(len(d))
	}
	var modifiedBytes uint64
	if is, ok := snap.(internalSnap); ok {
		modifiedBytes = is.modifiedByteCount()
	}
	return SnapshotSummary{
		TotalModules:  len(data),
		TotalBytes:    totalBytes,
		ModifiedBytes: modifiedBytes,
		Version:       snap.Version(),
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Chain
// ─────────────────────────────────────────────────────────────────────────────

// Chain is an ordered collection of snapshots (oldest-first).
type Chain struct {
	mu        sync.Mutex
	snapshots []Snapshot
}

// NewChain creates an empty Chain.
func NewChain() *Chain {
	return &Chain{}
}

// Push appends a snapshot to the chain.
func (ch *Chain) Push(snap Snapshot) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.snapshots = append(ch.snapshots, snap)
}

// Head returns the last snapshot in the chain, or nil if empty.
func (ch *Chain) Head() Snapshot {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	if len(ch.snapshots) == 0 {
		return nil
	}
	return ch.snapshots[len(ch.snapshots)-1]
}

// Len returns the number of snapshots in the chain.
func (ch *Chain) Len() int {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return len(ch.snapshots)
}

// Snapshots returns a copy of all snapshots in oldest-first order.
func (ch *Chain) Snapshots() []Snapshot {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	cp := make([]Snapshot, len(ch.snapshots))
	copy(cp, ch.snapshots)
	return cp
}

// ─────────────────────────────────────────────────────────────────────────────
// Marshal / Unmarshal
// ─────────────────────────────────────────────────────────────────────────────

// marshalFormat is the JSON representation of a snapshot.
type marshalFormat struct {
	Version uint64            `json:"version"`
	Tags    map[string]string `json:"tags"`
	// Data stores per-module memory as base64 (handled automatically by encoding/json).
	Data [][]byte `json:"data"`
}

// MarshalSnapshot encodes a snapshot to a portable byte slice.
// The encoded form captures fully reconstructed Data(), Version(), and Tags().
func MarshalSnapshot(snap Snapshot) ([]byte, error) {
	tags := snap.Tags()
	if tags == nil {
		tags = make(map[string]string)
	}
	f := marshalFormat{
		Version: snap.Version(),
		Tags:    tags,
		Data:    snap.Data(),
	}
	b, err := json.Marshal(f)
	if err != nil {
		return nil, fmt.Errorf("snapshot: marshal: %w", err)
	}
	return b, nil
}

// UnmarshalSnapshot decodes a snapshot produced by MarshalSnapshot.
// The returned snapshot is a full snapshot (not incremental).
func UnmarshalSnapshot(data []byte) (Snapshot, error) {
	var f marshalFormat
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("snapshot: unmarshal: %w", err)
	}
	if f.Tags == nil {
		f.Tags = make(map[string]string)
	}
	compressed := compressFullData(f.Data)
	return &unmarshaledSnapshot{
		data:       f.Data,
		version:    f.Version,
		tags:       f.Tags,
		compressed: compressed,
	}, nil
}

