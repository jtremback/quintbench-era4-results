package snapshot

// Chain is an ordered sequence of snapshots, newest at the end.
type Chain struct {
	snaps []Snapshot
}

// NewChain creates an empty Chain.
func NewChain() *Chain {
	return &Chain{}
}

// Push appends snap to the chain.
func (c *Chain) Push(snap Snapshot) {
	c.snaps = append(c.snaps, snap)
}

// Head returns the most recently pushed snapshot, or nil if the chain is empty.
func (c *Chain) Head() Snapshot {
	if len(c.snaps) == 0 {
		return nil
	}
	return c.snaps[len(c.snaps)-1]
}

// Len returns the number of snapshots in the chain.
func (c *Chain) Len() int {
	return len(c.snaps)
}

// Snapshots returns a copy of all snapshots in oldest-first order.
func (c *Chain) Snapshots() []Snapshot {
	out := make([]Snapshot, len(c.snaps))
	copy(out, c.snaps)
	return out
}
