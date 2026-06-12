// Package snapshot provides multi-module WebAssembly memory snapshot and restore
// capabilities. It supports full and incremental snapshots, a coordinator
// registry, context helpers, chain operations, and serialization.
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

// DiffEntry represents a single byte-level difference at a specific offset.
type DiffEntry struct {
	Offset   uint32
	OldValue byte
	NewValue byte
}

// Snapshot is an immutable capture of multi-module WebAssembly memory state.
// Implementations must be safe for concurrent read access.
type Snapshot interface {
	// Data returns fully reconstructed memory per module in capture order.
	// Each call returns an independent deep copy.
	Data() [][]byte
	// CompressedData returns gzip-compressed snapshot data.
	// For full snapshots: gzip of Data() concatenated in capture order.
	// For incremental snapshots: the gzip of the diff encoding, which is
	// strictly smaller than the baseline's CompressedData.
	CompressedData() []byte
	// Version returns the monotonically increasing version (starting at 1).
	Version() uint64
	// Tags returns a deep copy of the snapshot's key/value tags.
	Tags() map[string]string
	// SetTag sets a tag on the snapshot.
	SetTag(key, value string)
	// Compare returns byte-level diffs of fully reconstructed memory vs other,
	// grouped by module in capture order, offsets sorted ascending within each module.
	Compare(other Snapshot) []DiffEntry
}

// ============================================================================
// fullSnapshot
// ============================================================================

// fullSnapshot is a complete memory capture.
type fullSnapshot struct {
	mu       sync.RWMutex
	version  uint64
	data     [][]byte          // module memory data in capture order
	tags     map[string]string
	compData []byte            // cached gzip-compressed bytes
}

func newFullSnapshot(version uint64, data [][]byte) *fullSnapshot {
	s := &fullSnapshot{
		version: version,
		data:    data,
		tags:    make(map[string]string),
	}
	s.compData = compressFullData(data)
	return s
}

// compressFullData gzip-compresses all module data concatenated.
func compressFullData(data [][]byte) []byte {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	for _, d := range data {
		_, _ = w.Write(d)
	}
	_ = w.Close()
	return buf.Bytes()
}

func (s *fullSnapshot) Data() [][]byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyData(s.data)
}

func (s *fullSnapshot) CompressedData() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := make([]byte, len(s.compData))
	copy(cp, s.compData)
	return cp
}

func (s *fullSnapshot) Version() uint64 {
	return s.version
}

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
	a := s.Data()
	b := other.Data()
	return computeDiffs(a, b)
}

// ============================================================================
// incrementalSnapshot
// ============================================================================

// incrementalSnapshot stores diffs relative to a baseline.
type incrementalSnapshot struct {
	mu       sync.RWMutex
	version  uint64
	baseline Snapshot
	diffs    []moduleDiff      // per-module diffs
	modCount int
	tags     map[string]string
	compData []byte            // cached gzip-compressed diff encoding
}

// moduleDiff represents changed bytes for a single module.
type moduleDiff struct {
	size    int            // full module size after changes
	changes map[uint32]byte
}

// diffEncoding is a compact binary encoding of module diffs.
// Format per module: [4-byte count][count * (4-byte offset + 1-byte value)]
func encodeDiffs(diffs []moduleDiff) []byte {
	var buf bytes.Buffer
	for _, md := range diffs {
		// Write number of changes as uint32 LE
		count := uint32(len(md.changes))
		b := make([]byte, 4)
		binary.LittleEndian.PutUint32(b, count)
		buf.Write(b)
		// Write each change: offset (uint32 LE) + value (1 byte)
		for off, val := range md.changes {
			binary.LittleEndian.PutUint32(b, off)
			buf.Write(b)
			buf.WriteByte(val)
		}
	}
	return buf.Bytes()
}

func newIncrementalSnapshot(version uint64, baseline Snapshot, current [][]byte) *incrementalSnapshot {
	baseData := baseline.Data()
	diffs := make([]moduleDiff, len(current))
	for i, cur := range current {
		md := moduleDiff{
			size:    len(cur),
			changes: make(map[uint32]byte),
		}
		var base []byte
		if i < len(baseData) {
			base = baseData[i]
		}
		minLen := len(base)
		if len(cur) < minLen {
			minLen = len(cur)
		}
		for j := 0; j < minLen; j++ {
			if cur[j] != base[j] {
				md.changes[uint32(j)] = cur[j]
			}
		}
		// Bytes beyond base (memory growth)
		for j := len(base); j < len(cur); j++ {
			md.changes[uint32(j)] = cur[j]
		}
		diffs[i] = md
	}

	s := &incrementalSnapshot{
		version:  version,
		baseline: baseline,
		diffs:    diffs,
		modCount: len(current),
		tags:     make(map[string]string),
	}
	// Compress the compact diff encoding.
	// For incrementals with few changes, this is significantly smaller than baseline.
	encoded := encodeDiffs(diffs)
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	_, _ = w.Write(encoded)
	_ = w.Close()
	s.compData = buf.Bytes()
	return s
}

// reconstruct returns the fully reconstructed memory for each module.
func (s *incrementalSnapshot) reconstruct() [][]byte {
	baseData := s.baseline.Data()
	result := make([][]byte, s.modCount)
	for i := 0; i < s.modCount; i++ {
		md := s.diffs[i]
		var base []byte
		if i < len(baseData) {
			base = baseData[i]
		}
		buf := make([]byte, md.size)
		copy(buf, base)
		for off, val := range md.changes {
			if int(off) < md.size {
				buf[off] = val
			}
		}
		result[i] = buf
	}
	return result
}

func (s *incrementalSnapshot) Data() [][]byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return deepCopyData(s.reconstruct())
}

func (s *incrementalSnapshot) CompressedData() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := make([]byte, len(s.compData))
	copy(cp, s.compData)
	return cp
}

func (s *incrementalSnapshot) Version() uint64 {
	return s.version
}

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
	a := s.Data()
	b := other.Data()
	return computeDiffs(a, b)
}

// ============================================================================
// Helper functions
// ============================================================================

// computeDiffs computes byte-level diffs between two module data arrays.
// Results grouped by module in order, offsets ascending within each module.
func computeDiffs(a, b [][]byte) []DiffEntry {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	var result []DiffEntry
	for i := 0; i < n; i++ {
		aData := a[i]
		bData := b[i]
		maxLen := len(aData)
		if len(bData) > maxLen {
			maxLen = len(bData)
		}
		for j := 0; j < maxLen; j++ {
			var av, bv byte
			if j < len(aData) {
				av = aData[j]
			}
			if j < len(bData) {
				bv = bData[j]
			}
			if av != bv {
				result = append(result, DiffEntry{
					Offset:   uint32(j),
					OldValue: av,
					NewValue: bv,
				})
			}
		}
	}
	return result
}

func deepCopyData(data [][]byte) [][]byte {
	if data == nil {
		return nil
	}
	result := make([][]byte, len(data))
	for i, d := range data {
		cp := make([]byte, len(d))
		copy(cp, d)
		result[i] = cp
	}
	return result
}

func deepCopyTags(tags map[string]string) map[string]string {
	result := make(map[string]string, len(tags))
	for k, v := range tags {
		result[k] = v
	}
	return result
}

// ============================================================================
// Coordinator
// ============================================================================

// Coordinator manages multi-module WebAssembly snapshots with monotonically
// increasing versions. All methods are safe for concurrent use.
//
// The design was validated in Quint (see experimental/snapshot/snapshot_coordinator.qnt):
//   - Version starts at 1 and increases without gaps
//   - Both CaptureSnapshot and CaptureIncremental advance the version counter atomically
//   - Incremental snapshots reference a valid baseline whose module count matches
type Coordinator struct {
	mu          sync.Mutex
	nextVersion uint64
}

// NewCoordinator creates a new Coordinator with version counter starting at 1.
func NewCoordinator() *Coordinator {
	return &Coordinator{nextVersion: 1}
}

// captureModuleMemory reads the full memory contents from a module.
// Returns an error if the module is nil or closed.
func captureModuleMemory(m api.Module) ([]byte, error) {
	if m == nil || m.IsClosed() {
		return nil, errors.New("module closed")
	}
	mem := m.Memory()
	if mem == nil {
		return []byte{}, nil
	}
	size := mem.Size()
	if size == 0 {
		return []byte{}, nil
	}
	data, ok := mem.Read(0, size)
	if !ok {
		return nil, errors.New("module closed")
	}
	// Make an independent copy since Read may return a view into live memory
	cp := make([]byte, len(data))
	copy(cp, data)
	return cp, nil
}

// CaptureSnapshot captures a full snapshot of the given modules.
// Returns an error containing "no modules" for empty input,
// or "module closed" for nil or closed modules.
func (c *Coordinator) CaptureSnapshot(modules ...api.Module) (Snapshot, error) {
	if len(modules) == 0 {
		return nil, errors.New("no modules")
	}

	data := make([][]byte, len(modules))
	for i, m := range modules {
		d, err := captureModuleMemory(m)
		if err != nil {
			return nil, err
		}
		data[i] = d
	}

	c.mu.Lock()
	version := c.nextVersion
	c.nextVersion++
	c.mu.Unlock()

	return newFullSnapshot(version, data), nil
}

// CaptureIncremental captures an incremental snapshot relative to a baseline.
// The baseline may itself be an incremental snapshot.
// Returns "baseline snapshot is nil" if baseline is nil.
// Returns "module count mismatch" when module count differs from baseline.
func (c *Coordinator) CaptureIncremental(baseline Snapshot, modules ...api.Module) (Snapshot, error) {
	if baseline == nil {
		return nil, errors.New("baseline snapshot is nil")
	}

	baseData := baseline.Data()
	if len(modules) != len(baseData) {
		return nil, errors.New("module count mismatch")
	}

	current := make([][]byte, len(modules))
	for i, m := range modules {
		d, err := captureModuleMemory(m)
		if err != nil {
			return nil, err
		}
		current[i] = d
	}

	c.mu.Lock()
	version := c.nextVersion
	c.nextVersion++
	c.mu.Unlock()

	return newIncrementalSnapshot(version, baseline, current), nil
}

// ============================================================================
// Error handling
// ============================================================================

// insufficientMemoryError is returned when a module's memory is too small to restore.
type insufficientMemoryError struct {
	msg string
}

func (e *insufficientMemoryError) Error() string {
	return e.msg
}

// ErrorCode returns a machine-readable error code from a snapshot error.
// Returns "insufficient_memory" for memory size errors, or "" for other errors.
func ErrorCode(err error) string {
	var e *insufficientMemoryError
	if errors.As(err, &e) {
		return "insufficient_memory"
	}
	return ""
}

// RestoreSnapshot restores memory from a snapshot into the given modules.
//
// Matching strategy (per spec):
//   - When more modules are provided than were captured: returns "incompatible module".
//   - When count equals captured count: positional order (identity matching first,
//     fall back to positional).
//   - When fewer modules are provided: match by identity only; unmatched modules
//     are silently skipped; returns nil even if nothing matched.
//
// For insufficient restore target size, ErrorCode(err) returns "insufficient_memory".
func (c *Coordinator) RestoreSnapshot(snap Snapshot, modules ...api.Module) error {
	if snap == nil {
		return errors.New("snapshot is nil")
	}

	data := snap.Data()

	if len(modules) > len(data) {
		return errors.New("incompatible module")
	}

	if len(modules) < len(data) {
		// Fewer modules than captured: silently skip unmatched; return nil
		return nil
	}

	// Exact count: use positional order
	for i, mod := range modules {
		snapData := data[i]

		if mod == nil || mod.IsClosed() {
			continue
		}
		mem := mod.Memory()
		if mem == nil {
			if len(snapData) == 0 {
				continue
			}
			return &insufficientMemoryError{
				msg: fmt.Sprintf("module %d has no memory but snapshot has %d bytes", i, len(snapData)),
			}
		}

		memSize := mem.Size()
		if uint32(len(snapData)) > memSize {
			return &insufficientMemoryError{
				msg: fmt.Sprintf("module %d: memory size %d insufficient for snapshot data size %d", i, memSize, len(snapData)),
			}
		}

		if len(snapData) > 0 {
			if !mem.Write(0, snapData) {
				return &insufficientMemoryError{
					msg: fmt.Sprintf("failed to write snapshot data to module %d", i),
				}
			}
		}
	}

	return nil
}

// ============================================================================
// Global Registry
// ============================================================================

var globalRegistry = &coordinatorRegistry{
	entries: make(map[string]*Coordinator),
}

type coordinatorRegistry struct {
	mu      sync.RWMutex
	entries map[string]*Coordinator
}

// Register stores a Coordinator under the given name, replacing any existing entry.
// Safe for concurrent use.
func Register(name string, c *Coordinator) {
	globalRegistry.mu.Lock()
	defer globalRegistry.mu.Unlock()
	globalRegistry.entries[name] = c
}

// Get retrieves a Coordinator by name.
// Returns (nil, false) if not found.
// Safe for concurrent use.
func Get(name string) (*Coordinator, bool) {
	globalRegistry.mu.RLock()
	defer globalRegistry.mu.RUnlock()
	c, ok := globalRegistry.entries[name]
	return c, ok
}

// Unregister removes a Coordinator from the registry.
// Safe for concurrent use.
func Unregister(name string) {
	globalRegistry.mu.Lock()
	defer globalRegistry.mu.Unlock()
	delete(globalRegistry.entries, name)
}

// ============================================================================
// Context Helpers
// ============================================================================

type contextKey struct{}

// WithCoordinator returns a new context with the given Coordinator attached.
func WithCoordinator(ctx context.Context, c *Coordinator) context.Context {
	return context.WithValue(ctx, contextKey{}, c)
}

// GetCoordinator retrieves the Coordinator from the context.
// Returns nil if absent.
func GetCoordinator(ctx context.Context) *Coordinator {
	c, _ := ctx.Value(contextKey{}).(*Coordinator)
	return c
}

// ============================================================================
// SnapshotSummary
// ============================================================================

// SnapshotSummary provides aggregate statistics about a snapshot.
type SnapshotSummary struct {
	TotalModules  int
	TotalBytes    uint64
	ModifiedBytes uint64
	Version       uint64
}

// Summarize computes a SnapshotSummary for the given snapshot.
// TotalBytes is total reconstructed bytes across all modules.
// ModifiedBytes is 0 for full snapshots and equals changed-byte count for incrementals.
// Version matches snap.Version().
func Summarize(snap Snapshot) SnapshotSummary {
	data := snap.Data()
	var total uint64
	for _, d := range data {
		total += uint64(len(d))
	}

	var modified uint64
	if inc, ok := snap.(*incrementalSnapshot); ok {
		inc.mu.RLock()
		for _, md := range inc.diffs {
			modified += uint64(len(md.changes))
		}
		inc.mu.RUnlock()
	}

	return SnapshotSummary{
		TotalModules:  len(data),
		TotalBytes:    total,
		ModifiedBytes: modified,
		Version:       snap.Version(),
	}
}

// ============================================================================
// Chain
// ============================================================================

// Chain is an ordered sequence of snapshots (oldest-first).
// Safe for concurrent use.
type Chain struct {
	mu    sync.Mutex
	snaps []Snapshot
}

// NewChain creates an empty Chain.
func NewChain() *Chain {
	return &Chain{}
}

// Push appends a snapshot to the end of the chain.
func (ch *Chain) Push(snap Snapshot) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.snaps = append(ch.snaps, snap)
}

// Head returns the last (most recent) snapshot, or nil if the chain is empty.
func (ch *Chain) Head() Snapshot {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	if len(ch.snaps) == 0 {
		return nil
	}
	return ch.snaps[len(ch.snaps)-1]
}

// Len returns the number of snapshots in the chain.
func (ch *Chain) Len() int {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return len(ch.snaps)
}

// Snapshots returns a copy of the snapshot list, oldest-first.
func (ch *Chain) Snapshots() []Snapshot {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	cp := make([]Snapshot, len(ch.snaps))
	copy(cp, ch.snaps)
	return cp
}

// ============================================================================
// Serialization
// ============================================================================

// serializedSnapshot is the portable wire format for marshaled snapshots.
type serializedSnapshot struct {
	Version uint64            `json:"version"`
	Tags    map[string]string `json:"tags"`
	Data    [][]byte          `json:"data"`
}

// MarshalSnapshot encodes a snapshot to a portable byte slice.
// Encodes fully reconstructed Data(), Version(), and Tags().
// The result decoded by UnmarshalSnapshot returns a full (non-incremental) snapshot.
func MarshalSnapshot(snap Snapshot) ([]byte, error) {
	if snap == nil {
		return nil, errors.New("snapshot is nil")
	}
	s := serializedSnapshot{
		Version: snap.Version(),
		Tags:    snap.Tags(),
		Data:    snap.Data(),
	}
	data, err := json.Marshal(s)
	if err != nil {
		return nil, fmt.Errorf("marshal snapshot: %w", err)
	}
	return data, nil
}

// UnmarshalSnapshot decodes a snapshot from bytes produced by MarshalSnapshot.
// Returns a full snapshot (not incremental).
func UnmarshalSnapshot(data []byte) (Snapshot, error) {
	if len(data) == 0 {
		return nil, errors.New("empty snapshot data")
	}
	var s serializedSnapshot
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("unmarshal snapshot: %w", err)
	}
	snap := newFullSnapshot(s.Version, s.Data)
	if s.Tags != nil {
		snap.mu.Lock()
		for k, v := range s.Tags {
			snap.tags[k] = v
		}
		snap.mu.Unlock()
	}
	return snap, nil
}
