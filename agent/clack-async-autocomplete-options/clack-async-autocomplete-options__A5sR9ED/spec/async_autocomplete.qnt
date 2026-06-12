// AsyncAutocomplete
// Models the async fetch lifecycle for autocomplete:
// - Only the latest fetch result may be applied (stale prevention)
// - AbortError must be silently ignored
// - Non-abort errors trigger retries or set loadError
// - loading=true while a fetch is in flight
// - On close/cancel/submit: abort all, reset transient state
module AsyncAutocomplete {

  // CONSTANTS
  pure val MAX_RETRIES = 2
  pure val NO_IN_FLIGHT = -1

  // STATE VARIABLES
  var fetchSeq: int
  var inFlightSeq: int
  var loading: bool
  var loadError: bool
  var searchTooShort: bool
  var retryCount: int
  var optionsApplied: bool
  var closed: bool

  // INVARIANTS
  val loadingImpliesInFlight: bool =
    loading implies (inFlightSeq >= 0)

  val closedImpliesNotLoading: bool =
    closed implies not(loading)

  val retryCountBounded: bool =
    retryCount <= MAX_RETRIES

  val allSafe: bool =
    loadingImpliesInFlight and closedImpliesNotLoading and retryCountBounded

  // WITNESSES (negated reachability; VIOLATED = good)
  val canSucceed: bool = not(optionsApplied and not(loading))
  val canRetry: bool = not(retryCount > 0)
  val canLoadError: bool = not(loadError)

  // ACTIONS
  action unchanged_all = all {
    fetchSeq' = fetchSeq,
    inFlightSeq' = inFlightSeq,
    loading' = loading,
    loadError' = loadError,
    searchTooShort' = searchTooShort,
    retryCount' = retryCount,
    optionsApplied' = optionsApplied,
    closed' = closed,
  }

  action startFetch: bool = all {
    not(closed),
    val newSeq = fetchSeq + 1
    all {
      fetchSeq' = newSeq,
      inFlightSeq' = newSeq,
      loading' = true,
      loadError' = false,
      searchTooShort' = searchTooShort,
      retryCount' = retryCount,
      optionsApplied' = optionsApplied,
      closed' = closed,
    }
  }

  action resolveSuccess(seq: int): bool = all {
    not(closed),
    inFlightSeq == seq,
    fetchSeq' = fetchSeq,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = false,
    searchTooShort' = searchTooShort,
    retryCount' = 0,
    optionsApplied' = true,
    closed' = closed,
  }

  action resolveAbortErr(seq: int): bool = all {
    inFlightSeq == seq,
    not(closed),
    fetchSeq' = fetchSeq,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = loadError,
    searchTooShort' = searchTooShort,
    retryCount' = retryCount,
    optionsApplied' = optionsApplied,
    closed' = closed,
  }

  action resolveOtherErrWithRetry(seq: int): bool = all {
    not(closed),
    inFlightSeq == seq,
    retryCount < MAX_RETRIES,
    val newRetry = retryCount + 1
    val newSeq = fetchSeq + 1
    all {
      fetchSeq' = newSeq,
      inFlightSeq' = newSeq,
      loading' = true,
      loadError' = false,
      searchTooShort' = searchTooShort,
      retryCount' = newRetry,
      optionsApplied' = optionsApplied,
      closed' = closed,
    }
  }

  action resolveOtherErrFinal(seq: int): bool = all {
    not(closed),
    inFlightSeq == seq,
    retryCount >= MAX_RETRIES,
    fetchSeq' = fetchSeq,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = true,
    searchTooShort' = searchTooShort,
    retryCount' = retryCount,
    optionsApplied' = optionsApplied,
    closed' = closed,
  }

  action searchTooShortAction: bool = all {
    not(closed),
    fetchSeq' = fetchSeq,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = loadError,
    searchTooShort' = true,
    retryCount' = retryCount,
    optionsApplied' = optionsApplied,
    closed' = closed,
  }

  action closePrompt: bool = all {
    not(closed),
    fetchSeq' = fetchSeq,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = false,
    searchTooShort' = false,
    retryCount' = 0,
    optionsApplied' = optionsApplied,
    closed' = true,
  }

  // INITIALIZATION
  action init: bool = all {
    fetchSeq' = 0,
    inFlightSeq' = NO_IN_FLIGHT,
    loading' = false,
    loadError' = false,
    searchTooShort' = false,
    retryCount' = 0,
    optionsApplied' = false,
    closed' = false,
  }

  // STEP
  action step: bool = {
    nondet seq = 0.to(fetchSeq + 1).oneOf()
    any {
      startFetch,
      resolveSuccess(seq),
      resolveAbortErr(seq),
      resolveOtherErrWithRetry(seq),
      resolveOtherErrFinal(seq),
      searchTooShortAction,
      closePrompt,
    }
  }
}
