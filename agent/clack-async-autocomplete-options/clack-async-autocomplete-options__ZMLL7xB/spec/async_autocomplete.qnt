// AsyncAutocomplete
// Models the async fetch lifecycle for autocomplete:
// stale-result protection, retry, cache invalidation, searchTooShort.
//
// Key invariants:
//  - loading=true implies an active fetch is in flight (activeFetchId > 0)
//  - hasLoadError and loading cannot both be true
//  - retryCount is bounded by MAX_RETRIES
//  - Stale fetch completions (id != activeFetchId) do NOT update optionsVersion
module AsyncAutocomplete {

  type FetchOutcome =
    | Success
    | AbortErr
    | OtherErr

  type State = {
    nextFetchId: int,
    activeFetchId: int,
    loading: bool,
    hasLoadError: bool,
    searchTooShort: bool,
    retryCount: int,
    optionsVersion: int,
    closed: bool
  }

  pure val MAX_RETRIES = 3

  pure def applyStartFetch(s: State): State = {
    val newId = s.nextFetchId + 1
    { ...s,
      nextFetchId: newId,
      activeFetchId: newId,
      loading: true,
      hasLoadError: false,
      searchTooShort: false
    }
  }

  // Only the ACTIVE fetch (id == activeFetchId) can update state.
  // Stale fetches (id != activeFetchId) are ignored (state unchanged).
  pure def applyCompleteFetch(s: State, id: int, outcome: FetchOutcome): State =
    if (s.closed or s.activeFetchId == 0 or id != s.activeFetchId) s
    else {
      match outcome {
        | Success => {
            { ...s,
              activeFetchId: 0,
              loading: false,
              hasLoadError: false,
              retryCount: 0,
              optionsVersion: s.optionsVersion + 1
            }
          }
        | AbortErr => {
            // silently ignored: loading=false, no loadError
            { ...s, activeFetchId: 0, loading: false }
          }
        | OtherErr => {
            if (s.retryCount < MAX_RETRIES) {
              // retry: keep loading, increment retryCount
              { ...s, retryCount: s.retryCount + 1 }
            } else {
              // exhausted retries: set loadError
              { ...s, activeFetchId: 0, loading: false, hasLoadError: true }
            }
          }
      }
    }

  // Invalidate (cache hit or searchTooShort): abort current fetch
  pure def applyInvalidate(s: State, isTooShort: bool): State = {
    { ...s, activeFetchId: 0, loading: false, searchTooShort: isTooShort }
  }

  // Close: abort, reset all transient state
  pure def applyClose(s: State): State = {
    { ...s,
      activeFetchId: 0,
      loading: false,
      hasLoadError: false,
      searchTooShort: false,
      retryCount: 0,
      closed: true
    }
  }

  var nextFetchId: int
  var activeFetchId: int
  var loading: bool
  var hasLoadError: bool
  var searchTooShort: bool
  var retryCount: int
  var optionsVersion: int
  var closed: bool

  val currentState: State = {
    nextFetchId: nextFetchId,
    activeFetchId: activeFetchId,
    loading: loading,
    hasLoadError: hasLoadError,
    searchTooShort: searchTooShort,
    retryCount: retryCount,
    optionsVersion: optionsVersion,
    closed: closed
  }

  // INVARIANTS

  // loading=true implies an active fetch in flight
  val loadingImpliesActive: bool =
    (not(loading)) or (activeFetchId > 0)

  // error and loading cannot coexist
  val noLoadErrorWhileLoading: bool =
    not(hasLoadError and loading)

  // retry count stays bounded
  val retryBounded: bool = retryCount <= MAX_RETRIES

  // activeFetchId is always <= nextFetchId
  val activeIdValid: bool =
    activeFetchId <= nextFetchId

  val allSafe: bool =
    loadingImpliesActive and noLoadErrorWhileLoading and retryBounded and activeIdValid

  // WITNESSES (negated — expect VIOLATED to confirm reachability)

  // Can we reach a state where results were loaded (optionsVersion > 0)?
  val canReachLoaded: bool = not(optionsVersion > 0 and not(loading))

  // Can we reach a load error after retries exhausted?
  val canReachLoadError: bool = not(hasLoadError)

  // Can we reach searchTooShort state?
  val canReachTooShort: bool = not(searchTooShort)

  action applyState(s: State): bool = all {
    nextFetchId' = s.nextFetchId,
    activeFetchId' = s.activeFetchId,
    loading' = s.loading,
    hasLoadError' = s.hasLoadError,
    searchTooShort' = s.searchTooShort,
    retryCount' = s.retryCount,
    optionsVersion' = s.optionsVersion,
    closed' = s.closed,
  }

  action startFetch: bool = all {
    not(closed),
    val s = applyStartFetch(currentState)
    applyState(s)
  }

  action completeFetch(id: int, outcome: FetchOutcome): bool = all {
    val s = applyCompleteFetch(currentState, id, outcome)
    applyState(s)
  }

  action invalidate(isTooShort: bool): bool = all {
    not(closed),
    val s = applyInvalidate(currentState, isTooShort)
    applyState(s)
  }

  action close: bool = all {
    not(closed),
    val s = applyClose(currentState)
    applyState(s)
  }

  action init: bool = all {
    nextFetchId' = 0,
    activeFetchId' = 0,
    loading' = false,
    hasLoadError' = false,
    searchTooShort' = false,
    retryCount' = 0,
    optionsVersion' = 0,
    closed' = false,
  }

  action step: bool = {
    nondet id = 0.to(5).oneOf()
    nondet outcome = Set(Success, AbortErr, OtherErr).oneOf()
    nondet isTooShort = Set(true, false).oneOf()
    any {
      startFetch,
      completeFetch(id, outcome),
      invalidate(isTooShort),
      close,
    }
  }
}
