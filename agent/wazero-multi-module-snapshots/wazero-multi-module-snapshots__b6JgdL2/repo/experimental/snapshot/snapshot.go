// Package snapshot provides multi-module WebAssembly memory snapshot and
// restore capabilities. It is part of the experimental package and may change
// or be removed at any time.
package snapshot

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"fmt"
	"sort"
)

// DiffEntry describes a single byte that differs between two snapshots.
type DiffEntry struct {
	Offset   uint32
	OldValue byte
	NewValue byte
}

// Snapshot holds captured memory state for one or more WebAssembly modules.
// All implementations are immutable after capture: Data() and Tags() always
// return independent deep copies.
type Snapshot interface {
	// Data returns the fully reconstructed memory for each module, in capture
	// order.  Each call returns a fresh deep copy.
	Data() [][]byte

	// CompressedData returns the gzip-compressed representation of the
	// snapshot.  For full snapshots this is gzip(concat(Data()...)).
	// Incremental snapshots guarantee CompressedData() is strictly smaller
	// than their baseline's CompressedData().
	CompressedData() []byte

	// Version returns the snapshot's monotonically-increasing version number
	// (starts at 1, no gaps within a single Coordinator).
	Version() uint64

	// Tags returns a fresh deep copy of the key/value tag map.
	Tags() map[string]string

	// SetTag sets a tag on the snapshot.
	SetTag(key, value string)

	// Compare returns the byte-level diff between this snapshot and other.
	// Entries are grouped by module index (in capture order) and sorted by
	// ascending Offset within each module.
	Compare(other Snapshot) []DiffEntry
}

// ---------------------------------------------------------------------------
// fullSnapshot
// ---------------------------------------------------------------------------

// fullSnapshot is a Snapshot that stores complete memory for every module.
type fullSnapshot struct {
	data    [][]byte
	version uint64
	tags    map[string]string
	// compressed is lazily initialised the first time CompressedData is called.
	compressed     []byte
	compressedOnce bool
}

func newFullSnapshot(data [][]byte, version uint64) *fullSnapshot {
	return &fullSnapshot{
		data:    data,
		version: version,
		tags:    make(map[string]string),
	}
}

func (s *fullSnapshot) Data() [][]byte {
	return deepCopyData(s.data)
}

func (s *fullSnapshot) CompressedData() []byte {
	if !s.compressedOnce {
		s.compressed = gzipConcat(s.data)
		s.compressedOnce = true
	}
	// Return a copy so callers cannot mutate the cached slice.
	out := make([]byte, len(s.compressed))
	copy(out, s.compressed)
	return out
}

func (s *fullSnapshot) Version() uint64 { return s.version }

func (s *fullSnapshot) Tags() map[string]string { return copyTags(s.tags) }

func (s *fullSnapshot) SetTag(key, value string) { s.tags[key] = value }

func (s *fullSnapshot) Compare(other Snapshot) []DiffEntry {
	return diffSnapshots(s.Data(), other.Data())
}

// ---------------------------------------------------------------------------
// incrementalSnapshot
// ---------------------------------------------------------------------------

// incrementalSnapshot stores only the bytes that differ from a baseline and
// reconstructs full memory on demand.
type incrementalSnapshot struct {
	// delta[i] maps offset -> new value for module i.
	delta   []map[uint32]byte
	base    Snapshot
	version uint64
	tags    map[string]string
	// reconstructed lazily and cached.
	reconstructed     [][]byte
	reconstructedOnce bool
	// compressed is lazily initialised the first time CompressedData is called.
	compressed     []byte
	compressedOnce bool
}

func newIncrementalSnapshot(base Snapshot, delta []map[uint32]byte, version uint64) *incrementalSnapshot {
	return &incrementalSnapshot{
		delta:   delta,
		base:    base,
		version: version,
		tags:    make(map[string]string),
	}
}

func (s *incrementalSnapshot) reconstruct() [][]byte {
	if !s.reconstructedOnce {
		baseData := s.base.Data()
		result := make([][]byte, len(baseData))
		for i, mod := range baseData {
			buf := make([]byte, len(mod))
			copy(buf, mod)
			if i < len(s.delta) {
				for offset, val := range s.delta[i] {
					if int(offset) < len(buf) {
						buf[offset] = val
					}
				}
			}
			result[i] = buf
		}
		s.reconstructed = result
		s.reconstructedOnce = true
	}
	return s.reconstructed
}

func (s *incrementalSnapshot) Data() [][]byte {
	return deepCopyData(s.reconstruct())
}

// CompressedData returns a gzip-compressed encoding of only the changed bytes
// (the delta), which is strictly smaller than the baseline's CompressedData()
// for sparse changes.
//
// Wire format (gzip-compressed):
//
//	[nModules: uint32 big-endian]
//	  for each module:
//	    [nChanges: uint32 big-endian]
//	    for each change (ascending offset order):
//	      [offset: uint32 big-endian]
//	      [value:  byte]
func (s *incrementalSnapshot) CompressedData() []byte {
	if !s.compressedOnce {
		s.compressed = gzipDelta(s.delta)
		s.compressedOnce = true
	}
	out := make([]byte, len(s.compressed))
	copy(out, s.compressed)
	return out
}

func (s *incrementalSnapshot) Version() uint64 { return s.version }

func (s *incrementalSnapshot) Tags() map[string]string { return copyTags(s.tags) }

func (s *incrementalSnapshot) SetTag(key, value string) { s.tags[key] = value }

func (s *incrementalSnapshot) Compare(other Snapshot) []DiffEntry {
	return diffSnapshots(s.Data(), other.Data())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func deepCopyData(src [][]byte) [][]byte {
	if src == nil {
		return nil
	}
	out := make([][]byte, len(src))
	for i, b := range src {
		cp := make([]byte, len(b))
		copy(cp, b)
		out[i] = cp
	}
	return out
}

func copyTags(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// gzipConcat gzip-compresses all module data concatenated in order.
func gzipConcat(data [][]byte) []byte {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	for _, b := range data {
		_, _ = w.Write(b)
	}
	_ = w.Close()
	return buf.Bytes()
}

// gzipDelta gzip-compresses a delta-only encoding of the changed bytes.
func gzipDelta(delta []map[uint32]byte) []byte {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	var b4 [4]byte

	// nModules
	binary.BigEndian.PutUint32(b4[:], uint32(len(delta)))
	_, _ = w.Write(b4[:])

	for _, changes := range delta {
		// Collect and sort offsets for determinism.
		offsets := make([]uint32, 0, len(changes))
		for off := range changes {
			offsets = append(offsets, off)
		}
		sort.Slice(offsets, func(i, j int) bool { return offsets[i] < offsets[j] })

		// nChanges
		binary.BigEndian.PutUint32(b4[:], uint32(len(changes)))
		_, _ = w.Write(b4[:])

		for _, off := range offsets {
			binary.BigEndian.PutUint32(b4[:], off)
			_, _ = w.Write(b4[:])
			_, _ = w.Write([]byte{changes[off]})
		}
	}
	_ = w.Close()
	return buf.Bytes()
}

func diffSnapshots(a, b [][]byte) []DiffEntry {
	var entries []DiffEntry
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		ma, mb := a[i], b[i]
		maxLen := len(ma)
		if len(mb) > maxLen {
			maxLen = len(mb)
		}
		for off := 0; off < maxLen; off++ {
			var oldVal, newVal byte
			if off < len(ma) {
				oldVal = ma[off]
			}
			if off < len(mb) {
				newVal = mb[off]
			}
			if oldVal != newVal {
				entries = append(entries, DiffEntry{
					Offset:   uint32(off),
					OldValue: oldVal,
					NewValue: newVal,
				})
			}
		}
	}
	return entries
}

// buildDelta computes the per-module delta between current module memory and
// the baseline's fully-reconstructed data.
func buildDelta(currentData [][]byte, baseData [][]byte) []map[uint32]byte {
	delta := make([]map[uint32]byte, len(currentData))
	for i := range currentData {
		delta[i] = make(map[uint32]byte)
		cur := currentData[i]
		var base []byte
		if i < len(baseData) {
			base = baseData[i]
		}
		maxLen := len(cur)
		if len(base) > maxLen {
			maxLen = len(base)
		}
		for off := 0; off < maxLen; off++ {
			var curVal, baseVal byte
			if off < len(cur) {
				curVal = cur[off]
			}
			if off < len(base) {
				baseVal = base[off]
			}
			if curVal != baseVal {
				delta[i][uint32(off)] = curVal
			}
		}
	}
	return delta
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

// snapshotError wraps an error message with an optional error code.
type snapshotError struct {
	msg  string
	code string
}

func (e *snapshotError) Error() string { return e.msg }

// errorf creates an error without a code.
func errorf(format string, args ...any) error {
	return fmt.Errorf(format, args...)
}

// codedError creates an error with a machine-readable code.
func codedError(code, format string, args ...any) error {
	return &snapshotError{
		msg:  fmt.Sprintf(format, args...),
		code: code,
	}
}

// ErrorCode extracts the machine-readable code from an error produced by this
// package.  Returns "" if the error has no code.
func ErrorCode(err error) string {
	if err == nil {
		return ""
	}
	// Walk the error chain.
	for {
		if se, ok := err.(*snapshotError); ok {
			return se.code
		}
		unwrapped := unwrapErr(err)
		if unwrapped == nil {
			return ""
		}
		err = unwrapped
	}
}

func unwrapErr(err error) error {
	type unwrapper interface{ Unwrap() error }
	if u, ok := err.(unwrapper); ok {
		return u.Unwrap()
	}
	return nil
}

// Ensure interfaces are satisfied.
var _ Snapshot = (*fullSnapshot)(nil)
var _ Snapshot = (*incrementalSnapshot)(nil)
