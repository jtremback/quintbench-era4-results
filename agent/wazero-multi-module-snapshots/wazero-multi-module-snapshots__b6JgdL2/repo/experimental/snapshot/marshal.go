package snapshot

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"fmt"
	"io"
)

// MarshalSnapshot encodes snap portably as a byte slice.  The encoding
// captures the fully-reconstructed Data(), Version(), and Tags().  The
// returned Snapshot from UnmarshalSnapshot is always a full snapshot (not
// incremental).
//
// Wire format:
//
//	[version: uint64 big-endian]
//	[nModules: uint32 big-endian]
//	  for each module:
//	    [dataLen: uint32 big-endian]
//	    [data: dataLen bytes]
//	[nTags: uint32 big-endian]
//	  for each tag:
//	    [keyLen: uint32 big-endian]
//	    [key: keyLen bytes]
//	    [valLen: uint32 big-endian]
//	    [val: valLen bytes]
//
// The whole payload is then gzip-compressed.
func MarshalSnapshot(snap Snapshot) ([]byte, error) {
	if snap == nil {
		return nil, fmt.Errorf("snapshot is nil")
	}
	data := snap.Data()
	tags := snap.Tags()
	version := snap.Version()

	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)

	// version
	if err := writeUint64(w, version); err != nil {
		return nil, err
	}
	// nModules
	if err := writeUint32(w, uint32(len(data))); err != nil {
		return nil, err
	}
	// module data
	for _, b := range data {
		if err := writeUint32(w, uint32(len(b))); err != nil {
			return nil, err
		}
		if _, err := w.Write(b); err != nil {
			return nil, err
		}
	}
	// nTags
	if err := writeUint32(w, uint32(len(tags))); err != nil {
		return nil, err
	}
	// tags
	for k, v := range tags {
		if err := writeString(w, k); err != nil {
			return nil, err
		}
		if err := writeString(w, v); err != nil {
			return nil, err
		}
	}

	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// UnmarshalSnapshot decodes a byte slice produced by MarshalSnapshot and
// returns a full snapshot.
func UnmarshalSnapshot(data []byte) (Snapshot, error) {
	if len(data) == 0 {
		return nil, fmt.Errorf("empty data")
	}
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("gzip open: %w", err)
	}
	defer r.Close()

	version, err := readUint64(r)
	if err != nil {
		return nil, fmt.Errorf("read version: %w", err)
	}

	nModules, err := readUint32(r)
	if err != nil {
		return nil, fmt.Errorf("read module count: %w", err)
	}

	modules := make([][]byte, nModules)
	for i := range modules {
		dataLen, err := readUint32(r)
		if err != nil {
			return nil, fmt.Errorf("read module %d length: %w", i, err)
		}
		b := make([]byte, dataLen)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, fmt.Errorf("read module %d data: %w", i, err)
		}
		modules[i] = b
	}

	nTags, err := readUint32(r)
	if err != nil {
		return nil, fmt.Errorf("read tag count: %w", err)
	}

	tags := make(map[string]string, nTags)
	for i := uint32(0); i < nTags; i++ {
		k, err := readString(r)
		if err != nil {
			return nil, fmt.Errorf("read tag key %d: %w", i, err)
		}
		v, err := readString(r)
		if err != nil {
			return nil, fmt.Errorf("read tag value %d: %w", i, err)
		}
		tags[k] = v
	}

	snap := newFullSnapshot(modules, version)
	for k, v := range tags {
		snap.SetTag(k, v)
	}
	return snap, nil
}

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

func writeUint64(w io.Writer, v uint64) error {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], v)
	_, err := w.Write(b[:])
	return err
}

func writeUint32(w io.Writer, v uint32) error {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	_, err := w.Write(b[:])
	return err
}

func writeString(w io.Writer, s string) error {
	if err := writeUint32(w, uint32(len(s))); err != nil {
		return err
	}
	_, err := w.Write([]byte(s))
	return err
}

func readUint64(r io.Reader) (uint64, error) {
	var b [8]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		return 0, err
	}
	return binary.BigEndian.Uint64(b[:]), nil
}

func readUint32(r io.Reader) (uint32, error) {
	var b [4]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		return 0, err
	}
	return binary.BigEndian.Uint32(b[:]), nil
}

func readString(r io.Reader) (string, error) {
	n, err := readUint32(r)
	if err != nil {
		return "", err
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return "", err
	}
	return string(b), nil
}
