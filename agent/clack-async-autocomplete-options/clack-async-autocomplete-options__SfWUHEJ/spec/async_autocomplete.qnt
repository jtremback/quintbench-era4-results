// AsyncAutocomplete
// Models the async fetch state machine for the autocomplete prompt.
// Key properties modeled:
//   1. Stale fetch results are never applied (only latest in-flight fetch result applies)
//   2. loading is true iff there is an in-flight fetch
//   3. On close/submit/cancel all transient async state is reset
//   4. searchTooShort and cache hits invalidate in-flight fetches
module AsyncAutocomplete {

  // =============================================
  // 1. TYPES
  // =============================================

  type Phase = Active | Submitted | Cancelled

  type FetchOutcome = FetchSuccess | FetchAbortError | FetchOtherError

  type State = {
    phase: Phase,
    // Monotonically increasing; every new fetch gets a unique id
    nextFetchId: int,
    // id of the currently in-flight fetch; -1 means none
    inflight: int,
    loading: bool,
    searchTooShort: bool,
    hasResults: bool,
    loadError: bool,
    retryCount: int,
    maxRetries: int,
    // Track which fetchId last wrote results (for stale-check invariant)
    lastAppliedId: int
  }

  // =============================================
  // 2. CONSTANTS
  // =============================================

  pure val MAX_RETRIES_CHOICES = Set(0, 1, 2, 3)

  // =============================================
  // 3. PURE FUNCTIONS
  // =============================================

  // Start a new fetch: abort previous, increment counter, set inflight
  pure def doStartFetch(s: State): State = {
    val newId = s.nextFetchId
    {
      ...s,
      nextFetchId: s.nextFetchId + 1,
      inflight: newId,
      loading: true,
      loadError: false,
      searchTooShort: false
    }
  }

  // Complete a fetch: only apply if id matches current inflight
  pure def doCompleteFetch(s: State, id: int, outcome: FetchOutcome): State = {
    if (id != s.inflight) {
      // Stale result — discard entirely
      s
    } else {
      match outcome {
        | FetchSuccess => {
            ...s,
            inflight: -1,
            loading: false,
            hasResults: true,
            loadError: false,
            retryCount: 0,
            lastAppliedId: id
          }
        | FetchAbortError => {
            // Silently ignore AbortError — just clear loading/inflight
            { ...s, inflight: -1, loading: false }
          }
        | FetchOtherError => {
            if (s.retryCount < s.maxRetries) {
              // Retry: start a new sub-fetch, bump retryCount
              val newId = s.nextFetchId
              {
                ...s,
                nextFetchId: s.nextFetchId + 1,
                inflight: newId,
                loading: true,
                retryCount: s.retryCount + 1
              }
            } else {
              // Exhausted retries — set error
              {
                ...s,
                inflight: -1,
                loading: false,
                loadError: true,
                hasResults: false,
                retryCount: 0
              }
            }
          }
      }
    }
  }

  // Cache hit: abort inflight, provide results immediately
  pure def doCacheHit(s: State): State = {
    { ...s, inflight: -1, loading: false, hasResults: true, loadError: false, retryCount: 0 }
  }

  // Enter searchTooShort: abort inflight, clear options, set flag
  pure def doSearchTooShort(s: State): State = {
    { ...s, inflight: -1, loading: false, hasResults: false, searchTooShort: true, retryCount: 0 }
  }

  // Close (submit/cancel): abort all async state, reset transient
  pure def doClose(s: State, p: Phase): State = {
    {
      ...s,
      phase: p,
      inflight: -1,
      loading: false,
      loadError: false,
      searchTooShort: false,
      retryCount: 0
    }
  }

  // =============================================
  // 4. STATE VARIABLES
  // =============================================

  var phase: Phase
  var nextFetchId: int
  var inflight: int
  var loading: bool
  var searchTooShort: bool
  var hasResults: bool
  var loadError: bool
  var retryCount: int
  var maxRetries: int
  var lastAppliedId: int

  val currentState: State = {
    phase: phase,
    nextFetchId: nextFetchId,
    inflight: inflight,
    loading: loading,
    searchTooShort: searchTooShort,
    hasResults: hasResults,
    loadError: loadError,
    retryCount: retryCount,
    maxRetries: maxRetries,
    lastAppliedId: lastAppliedId
  }

  // =============================================
  // 5. INVARIANTS
  // =============================================

  // loading iff inflight fetch exists
  val loadingConsistency: bool =
    (loading implies (inflight >= 0)) and
    (inflight >= 0 implies loading)

  // Applied id was a real fetch (never out-of-bounds)
  val appliedIdIsValid: bool =
    lastAppliedId < nextFetchId

  // After close, all transient async state is reset
  val cleanupOnClose: bool =
    (phase == Submitted or phase == Cancelled) implies
    (not(loading) and inflight == -1 and retryCount == 0)

  // retryCount only nonzero while loading (mid-retry)
  val retryCountClean: bool =
    (not(loading) and not(loadError)) implies retryCount == 0

  val allInvariants: bool =
    loadingConsistency and
    appliedIdIsValid and
    cleanupOnClose and
    retryCountClean

  // =============================================
  // 6. WITNESSES (negated reachability goals)
  // =============================================

  val canLoad: bool = not(loading)
  val canHaveResults: bool = not(hasResults)
  val canHaveError: bool = not(loadError)
  val canRetry: bool = not(retryCount > 0)
  val canStaleResult: bool = not(nextFetchId >= 3)

  // =============================================
  // 7. ACTIONS
  // =============================================

  action applyState(s: State): bool = all {
    phase' = s.phase,
    nextFetchId' = s.nextFetchId,
    inflight' = s.inflight,
    loading' = s.loading,
    searchTooShort' = s.searchTooShort,
    hasResults' = s.hasResults,
    loadError' = s.loadError,
    retryCount' = s.retryCount,
    maxRetries' = s.maxRetries,
    lastAppliedId' = s.lastAppliedId
  }

  // Start a fresh new fetch (aborts any existing)
  action startNewFetch: bool = all {
    phase == Active,
    applyState(doStartFetch(currentState))
  }

  // Complete the CURRENT in-flight fetch (models the fetch returning)
  action completeInflightFetch(outcome: FetchOutcome): bool = all {
    phase == Active,
    inflight >= 0,
    applyState(doCompleteFetch(currentState, inflight, outcome))
  }

  // Attempt to apply a STALE result (id that is NOT inflight)
  // Models what happens when an old fetch completes after a new one started
  action completeStaleResult: bool = all {
    phase == Active,
    nextFetchId >= 2,
    val staleId = nextFetchId - 2
    applyState(doCompleteFetch(currentState, staleId, FetchSuccess))
  }

  // Cache hit path
  action cacheHit: bool = all {
    phase == Active,
    applyState(doCacheHit(currentState))
  }

  // SearchTooShort path
  action enterSearchTooShort: bool = all {
    phase == Active,
    applyState(doSearchTooShort(currentState))
  }

  // Submit/cancel paths
  action submitPrompt: bool = all {
    phase == Active,
    applyState(doClose(currentState, Submitted))
  }

  action cancelPrompt: bool = all {
    phase == Active,
    applyState(doClose(currentState, Cancelled))
  }

  // =============================================
  // 8. INITIALIZATION
  // =============================================

  action init: bool = {
    nondet mr = MAX_RETRIES_CHOICES.oneOf()
    all {
      phase' = Active,
      nextFetchId' = 0,
      inflight' = -1,
      loading' = false,
      searchTooShort' = false,
      hasResults' = false,
      loadError' = false,
      retryCount' = 0,
      maxRetries' = mr,
      lastAppliedId' = -1
    }
  }

  // =============================================
  // 9. STEP ACTION
  // =============================================

  action step: bool = {
    nondet outcome = Set(FetchSuccess, FetchAbortError, FetchOtherError).oneOf()
    any {
      startNewFetch,
      completeInflightFetch(outcome),
      completeStaleResult,
      cacheHit,
      enterSearchTooShort,
      submitPrompt,
      cancelPrompt
    }
  }
}
