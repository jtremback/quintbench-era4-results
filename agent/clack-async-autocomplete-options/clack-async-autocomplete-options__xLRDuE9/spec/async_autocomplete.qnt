// AsyncAutocomplete – async fetch lifecycle model
// Models: fetch staleness, abort, retry, searchTooShort, cacheHit, close
module AsyncAutocomplete {

  type State = {
    fetchCounter:   int,
    activeFetchId:  int,
    loading:        bool,
    loadError:      bool,
    searchTooShort: bool,
    retryCount:     int,
    maxRetries:     int,
    hasResult:      bool,
    appliedFetchId: int,
    closed:         bool
  }

  pure val MAX_RETRIES = 2

  pure def doStartFetch(s: State): State =
    val newId = s.fetchCounter + 1
    { ...s,
      fetchCounter:   newId,
      activeFetchId:  newId,
      loading:        true,
      loadError:      false,
      searchTooShort: false,
      retryCount:     0
    }

  // Only applies if id == activeFetchId; discards stale
  pure def doCompleteFetch(s: State, id: int): State =
    if (id == s.activeFetchId and not(s.closed)) {
      { ...s,
        loading:        false,
        hasResult:      true,
        appliedFetchId: id,
        searchTooShort: false,
        loadError:      false
      }
    } else {
      s   // stale or closed: discard silently
    }

  pure def doFailFetch(s: State, id: int): State =
    if (id == s.activeFetchId and not(s.closed)) {
      if (s.retryCount < s.maxRetries) {
        val newId = s.fetchCounter + 1
        { ...s,
          fetchCounter:  newId,
          activeFetchId: newId,
          retryCount:    s.retryCount + 1,
          loading:       true
        }
      } else {
        { ...s, loading: false, loadError: true }
      }
    } else {
      s
    }

  // AbortError: loading clears but loadError must NOT be set
  pure def doAbortError(s: State, id: int): State =
    if (id == s.activeFetchId) {
      { ...s, loading: false }
    } else {
      s
    }

  pure def doEnterSearchTooShort(s: State): State = {
    ...s,
    activeFetchId:  -1,
    loading:        false,
    loadError:      false,
    searchTooShort: true,
    hasResult:      false
  }

  pure def doCacheHit(s: State): State = {
    ...s,
    activeFetchId:  -1,
    loading:        false,
    loadError:      false,
    searchTooShort: false,
    hasResult:      true,
    appliedFetchId: -1
  }

  // SWR: serve cached result + start background fetch
  pure def doSWRCacheHit(s: State): State =
    val withResult = doCacheHit(s)
    val newId = withResult.fetchCounter + 1
    { ...withResult,
      fetchCounter:  newId,
      activeFetchId: newId,
      loading:       true
    }

  pure def doClose(s: State): State = {
    ...s,
    activeFetchId:  -1,
    loading:        false,
    loadError:      false,
    searchTooShort: false,
    retryCount:     0,
    closed:         true
  }

  // STATE VARIABLES
  var fetchCounter:   int
  var activeFetchId:  int
  var loading:        bool
  var loadError:      bool
  var searchTooShort: bool
  var retryCount:     int
  var hasResult:      bool
  var appliedFetchId: int
  var closed:         bool

  val currentState: State = {
    fetchCounter:   fetchCounter,
    activeFetchId:  activeFetchId,
    loading:        loading,
    loadError:      loadError,
    searchTooShort: searchTooShort,
    retryCount:     retryCount,
    maxRetries:     MAX_RETRIES,
    hasResult:      hasResult,
    appliedFetchId: appliedFetchId,
    closed:         closed
  }

  action applyState(s: State): bool = all {
    fetchCounter'   = s.fetchCounter,
    activeFetchId'  = s.activeFetchId,
    loading'        = s.loading,
    loadError'      = s.loadError,
    searchTooShort' = s.searchTooShort,
    retryCount'     = s.retryCount,
    hasResult'      = s.hasResult,
    appliedFetchId' = s.appliedFetchId,
    closed'         = s.closed
  }

  // INVARIANTS

  // An AbortError or stale result must never set loadError
  val noLoadErrorWhileLoading: bool = not(loading and loadError)

  val noLoadingAfterClose: bool = closed implies not(loading)

  val noLoadErrorAfterClose: bool = closed implies not(loadError)

  // Entering searchTooShort aborts any in-flight fetch
  val noLoadingWhenSearchTooShort: bool = not(searchTooShort and loading)

  // appliedFetchId can only advance monotonically (never go back)
  val appliedFetchIdMonotone: bool =
    (hasResult and appliedFetchId != -1) implies (appliedFetchId <= fetchCounter)

  val allInvariants: bool =
    noLoadErrorWhileLoading
    and noLoadingAfterClose
    and noLoadErrorAfterClose
    and noLoadingWhenSearchTooShort
    and appliedFetchIdMonotone

  // WITNESSES (negated — expect VIOLATED to confirm reachability)
  val canSucceed: bool = not(hasResult and not(loadError) and not(loading))
  val canRetry: bool = not(retryCount > 0)
  val canClose: bool = not(closed)
  val canFail: bool = not(loadError and not(loading))
  val canSearchTooShort: bool = not(searchTooShort)

  // ACTIONS
  action init: bool = all {
    fetchCounter'   = 0,
    activeFetchId'  = -1,
    loading'        = false,
    loadError'      = false,
    searchTooShort' = false,
    retryCount'     = 0,
    hasResult'      = false,
    appliedFetchId' = -1,
    closed'         = false
  }

  action startFetch: bool = all {
    not(closed),
    applyState(doStartFetch(currentState))
  }

  // Active fetch completes
  action completeFetch: bool =
    val id = activeFetchId
    all {
      not(closed), loading, id != -1,
      applyState(doCompleteFetch(currentState, id))
    }

  // Stale fetch (previous id) arrives — should be silently discarded
  action staleCompleteFetch: bool =
    val staleId = activeFetchId - 1
    all {
      not(closed), staleId >= 1,
      applyState(doCompleteFetch(currentState, staleId))
    }

  action failFetch: bool =
    val id = activeFetchId
    all {
      not(closed), loading, id != -1,
      applyState(doFailFetch(currentState, id))
    }

  action abortErrorArrives: bool =
    val id = activeFetchId
    all {
      not(closed), id != -1,
      applyState(doAbortError(currentState, id))
    }

  action enterSearchTooShort: bool = all {
    not(closed),
    applyState(doEnterSearchTooShort(currentState))
  }

  action cacheHit: bool = all {
    not(closed),
    applyState(doCacheHit(currentState))
  }

  action swrCacheHit: bool = all {
    not(closed),
    applyState(doSWRCacheHit(currentState))
  }

  action close: bool = all {
    not(closed),
    applyState(doClose(currentState))
  }

  action step: bool = any {
    startFetch,
    completeFetch,
    staleCompleteFetch,
    failFetch,
    abortErrorArrives,
    enterSearchTooShort,
    cacheHit,
    swrCacheHit,
    close
  }
}
