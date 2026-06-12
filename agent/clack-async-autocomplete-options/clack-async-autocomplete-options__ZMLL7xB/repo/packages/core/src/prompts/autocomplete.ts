import type { Key } from 'node:readline';
import { styleText } from 'node:util';
import { findCursor } from '../utils/cursor.js';
import Prompt, { type PromptOptions } from './prompt.js';

interface OptionLike {
	value: unknown;
	label?: string;
	disabled?: boolean;
}

type FilterFunction<T extends OptionLike> = (search: string, opt: T) => boolean;

// Async resolver type: receives search and options (including AbortSignal)
type AsyncOptionsResolver<T extends OptionLike> = (
	search: string,
	opts: { signal: AbortSignal }
) => T[] | Promise<T[]>;

// Sync resolver type using 'this' binding (existing API)
type SyncOptionsResolver<T extends OptionLike> = (this: AutocompletePrompt<T>) => T[];

function getCursorForValue<T extends OptionLike>(
	selected: T['value'] | undefined,
	items: T[]
): number {
	if (selected === undefined) {
		return 0;
	}

	const currLength = items.length;

	// If filtering changed the available options, update cursor
	if (currLength === 0) {
		return 0;
	}

	// Try to maintain the same selected item
	const index = items.findIndex((item) => item.value === selected);
	return index !== -1 ? index : 0;
}

function defaultFilter<T extends OptionLike>(input: string, option: T): boolean {
	const label = option.label ?? String(option.value);
	return label.toLowerCase().includes(input.toLowerCase());
}

function normalisedValue<T>(multiple: boolean, values: T[] | undefined): T | T[] | undefined {
	if (!values) {
		return undefined;
	}
	if (multiple) {
		return values;
	}
	return values[0];
}

export interface AutocompleteOptions<T extends OptionLike>
	extends PromptOptions<T['value'] | T['value'][], AutocompletePrompt<T>> {
	options: T[] | SyncOptionsResolver<T> | AsyncOptionsResolver<T>;
	filter?: FilterFunction<T>;
	multiple?: boolean;
	/**
	 * When set (non-empty), pressing Tab with no input fills the field with this value
	 * and runs the normal filter/selection logic so the user can confirm with Enter.
	 * Tab only fills the input when the placeholder matches at least one option under
	 * the prompt's filter (so the value remains selectable).
	 */
	placeholder?: string;
	// ── Async options ────────────────────────────────────────────────────────
	/** Debounce delay for async fetches (ms). Default: 150. */
	debounceMs?: number;
	/** Cache fetched results by search key. */
	cacheResults?: boolean;
	/** Maximum number of entries in the cache (LRU eviction). Default: 100. */
	maxCacheSize?: number;
	/** Minimum input length before fetching. Empty string always fetches. Default: 0. */
	minSearchLength?: number;
	/** Maximum retry attempts on non-abort failure. Default: 0. */
	maxRetries?: number;
	/** Base delay between retries (ms). Default: 1000. */
	retryDelay?: number;
	/** Backoff strategy: 'linear' (constant delay) or 'exponential'. Default: 'linear'. */
	retryBackoff?: 'linear' | 'exponential';
	/** (Requires cacheResults) Serve cached results immediately and refetch in background. */
	staleWhileRevalidate?: boolean;
	/** Options to show when all retries are exhausted and loadError is set. */
	fallbackOptions?: T[];
	/** Minimum time (ms) loading stays true. Defers result application until elapsed. Default: 0. */
	loadingMinDuration?: number;
}

export default class AutocompletePrompt<T extends OptionLike> extends Prompt<
	T['value'] | T['value'][]
> {
	filteredOptions: T[];
	multiple: boolean;
	isNavigating = false;
	selectedValues: Array<T['value']> = [];

	focusedValue: T['value'] | undefined;
	#cursor = 0;
	#lastUserInput = '';
	#filterFn: FilterFunction<T>;
	#options: T[] | SyncOptionsResolver<T> | AsyncOptionsResolver<T>;
	#placeholder: string | undefined;

	// ── Async state (public, used by render) ─────────────────────────────────
	loading = false;
	loadError = '';
	searchTooShort = false;
	retryCount = 0;

	// ── Async detection ───────────────────────────────────────────────────────
	/** null = not yet determined; false = sync; true = async */
	#isAsync: boolean | null = null;

	// ── Fetch lifecycle ───────────────────────────────────────────────────────
	/** Monotonically increasing; used to detect stale results */
	#fetchId = 0;
	/** ID of the currently in-flight fetch; 0 = none */
	#activeFetchId = 0;
	#abortController: AbortController | null = null;
	#debounceTimer: ReturnType<typeof setTimeout> | null = null;
	#minDurationTimer: ReturnType<typeof setTimeout> | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#fetchStartTime = 0;
	#pendingFetchId = 0;
	#pendingResults: T[] | null = null;


	// ── Config ────────────────────────────────────────────────────────────────
	#debounceMs: number;
	#minSearchLength: number;
	#maxRetries: number;
	#retryDelay: number;
	#retryBackoff: 'linear' | 'exponential';
	#staleWhileRevalidate: boolean;
	#fallbackOptions: T[];
	#loadingMinDuration: number;
	#cacheEnabled: boolean;
	#maxCacheSize: number;
	#cache: Map<string, T[]> | null = null;

	get cursor(): number {
		return this.#cursor;
	}

	get userInputWithCursor() {
		if (!this.userInput) {
			return styleText(['inverse', 'hidden'], '_');
		}
		if (this._cursor >= this.userInput.length) {
			return `${this.userInput}█`;
		}
		const s1 = this.userInput.slice(0, this._cursor);
		const [s2, ...s3] = this.userInput.slice(this._cursor);
		return `${s1}${styleText('inverse', s2)}${s3.join('')}`;
	}

	get options(): T[] {
		if (this.#isAsync === true) {
			// For async, expose current filteredOptions as the "full" options list
			return this.filteredOptions;
		}
		if (typeof this.#options === 'function') {
			return (this.#options as SyncOptionsResolver<T>).call(this);
		}
		return this.#options as T[];
	}

	/** Clear the results cache. */
	clearCache(): void {
		this.#cache?.clear();
	}

	constructor(opts: AutocompleteOptions<T>) {
		super(opts);

		this.#options = opts.options;
		this.#placeholder = opts.placeholder;

		// Async configuration
		this.#debounceMs = opts.debounceMs ?? 150;
		this.#minSearchLength = opts.minSearchLength ?? 0;
		this.#maxRetries = opts.maxRetries ?? 0;
		this.#retryDelay = opts.retryDelay ?? 1000;
		this.#retryBackoff = opts.retryBackoff ?? 'linear';
		this.#staleWhileRevalidate = opts.staleWhileRevalidate ?? false;
		this.#fallbackOptions = opts.fallbackOptions ?? [];
		this.#loadingMinDuration = opts.loadingMinDuration ?? 0;
		this.#cacheEnabled = opts.cacheResults ?? false;
		this.#maxCacheSize = opts.maxCacheSize ?? 100;

		if (this.#cacheEnabled) {
			this.#cache = new Map();
		}

		this.multiple = opts.multiple === true;
		this.#filterFn = opts.filter ?? defaultFilter;

		// ── Initialize options ─────────────────────────────────────────────────
		if (Array.isArray(this.#options)) {
			// Static array – sync, no detection needed
			this.#isAsync = false;
			this.filteredOptions = [...this.#options];
		} else {
			// Function – call once to detect sync vs async.
			// Use initialUserInput for the initial search (detection call = first fetch).
			const initialSearch = opts.initialUserInput ?? '';
			const controller = new AbortController();
			const fetchId = ++this.#fetchId;
			this.#activeFetchId = fetchId;
			this.#abortController = controller;

			const result = (this.#options as any).call(this, initialSearch, {
				signal: controller.signal,
			});

			if (result != null && typeof (result as any).then === 'function') {
				// ASYNC detected
				this.#isAsync = true;
				this.loading = true;
				this.filteredOptions = [];
				this.#fetchStartTime = Date.now();
				(result as Promise<T[]>).then(
					(data) => this.#onFetchSuccess(fetchId, initialSearch, data),
					(err: unknown) => this.#onFetchError(fetchId, initialSearch, err)
				);
			} else {
				// SYNC detected
				this.#isAsync = false;
				this.#activeFetchId = 0;
				controller.abort();
				this.#abortController = null;
				const syncResult = result as T[];
				if (initialSearch) {
					this.filteredOptions = syncResult.filter((opt) =>
						this.#filterFn(initialSearch, opt)
					);
				} else {
					this.filteredOptions = [...syncResult];
				}
			}
		}

		// ── Handle initialValue ────────────────────────────────────────────────
		const options = this.#isAsync ? [] : (this.filteredOptions as T[]);
		let initialValues: unknown[] | undefined;
		if (opts.initialValue && Array.isArray(opts.initialValue)) {
			if (this.multiple) {
				initialValues = opts.initialValue;
			} else {
				initialValues = opts.initialValue.slice(0, 1);
			}
		} else {
			if (!this.multiple && options.length > 0) {
				initialValues = [options[0].value];
			}
		}

		if (initialValues) {
			for (const selectedValue of initialValues) {
				const selectedIndex = options.findIndex((opt) => opt.value === selectedValue);
				if (selectedIndex !== -1) {
					this.toggleSelected(selectedValue);
					this.#cursor = selectedIndex;
				}
			}
		}

		// Set focusedValue for both single and multiple modes
		if (this.#isAsync === false) {
			const focusedOpt = this.filteredOptions[this.#cursor];
			this.focusedValue = focusedOpt?.disabled ? undefined : focusedOpt?.value;
			if (!this.multiple) {
				if (this.focusedValue !== undefined && this.selectedValues.length === 0) {
					this.toggleSelected(this.focusedValue);
				}
			}
		}

		this.on('key', (char, key) => this.#onKey(char, key));
		this.on('userInput', (value) => this.#onUserInputChanged(value));
	}

	// ── Prompt lifecycle override ──────────────────────────────────────────────

	/**
	 * Overrides prompt() to:
	 * 1. Set up cleanup hooks for close/cancel/submit
	 * 2. For async with pending initial fetch: nothing extra needed (already in flight)
	 */
	override prompt(): Promise<T['value'] | T['value'][] | symbol | undefined> {
		const p = super.prompt();
		// super.prompt() runs the Promise constructor synchronously, which:
		// - Creates readline, sets up listeners
		// - Calls this.render() → state changes from 'initial' to 'active'
		// So after super.prompt() returns, the prompt is active and re-renders are safe.
		return p;
	}

	protected override close(): void {
		this.#cleanup();
		super.close();
	}

	// ── Key handling ───────────────────────────────────────────────────────────

	protected override _isActionKey(char: string | undefined, key: Key): boolean {
		return (
			char === '\t' ||
			(this.multiple &&
				this.isNavigating &&
				key.name === 'space' &&
				char !== undefined &&
				char !== '')
		);
	}

	#onKey(_char: string | undefined, key: Key): void {
		const isUpKey = key.name === 'up';
		const isDownKey = key.name === 'down';
		const isReturnKey = key.name === 'return';

		// Tab with empty input and placeholder: fill input with placeholder
		const isEmptyOrOnlyTab = this.userInput === '' || this.userInput === '\t';
		const placeholder = this.#placeholder;
		const options = this.options;
		const placeholderMatchesOption =
			placeholder !== undefined &&
			placeholder !== '' &&
			options.some((opt) => !opt.disabled && this.#filterFn(placeholder, opt));
		if (key.name === 'tab' && isEmptyOrOnlyTab && placeholderMatchesOption) {
			if (this.userInput === '\t') {
				this._clearUserInput();
			}
			this._setUserInput(placeholder, true);
			this.isNavigating = false;
			return;
		}

		// Navigation
		if (isUpKey || isDownKey) {
			this.#cursor = findCursor(this.#cursor, isUpKey ? -1 : 1, this.filteredOptions);
			this.focusedValue = this.filteredOptions[this.#cursor]?.value;
			if (!this.multiple) {
				this.selectedValues = [this.focusedValue];
			}
			this.isNavigating = true;
		} else if (isReturnKey) {
			this.value = normalisedValue(this.multiple, this.selectedValues);
		} else {
			if (this.multiple) {
				if (
					this.focusedValue !== undefined &&
					(key.name === 'tab' || (this.isNavigating && key.name === 'space'))
				) {
					this.toggleSelected(this.focusedValue);
				} else {
					this.isNavigating = false;
				}
			} else {
				if (this.focusedValue) {
					this.selectedValues = [this.focusedValue];
				}
				this.isNavigating = false;
			}
		}
	}


	toggleSelected(value: T['value']) {
		if (this.filteredOptions.length === 0) {
			return;
		}

		if (this.multiple) {
			if (this.selectedValues.includes(value)) {
				this.selectedValues = this.selectedValues.filter((v) => v !== value);
			} else {
				this.selectedValues = [...this.selectedValues, value];
			}
		} else {
			this.selectedValues = [value];
		}
	}

	// ── User input handling ────────────────────────────────────────────────────

	#onUserInputChanged(value: string): void {
		if (value === this.#lastUserInput) return;
		this.#lastUserInput = value;

		if (this.#isAsync === true) {
			// Async path: schedule debounced fetch
			this.#scheduleFetch(value);
		} else {
			// Sync path: filter locally (existing behaviour)
			const options = this.options;
			if (value) {
				this.filteredOptions = options.filter((opt) => this.#filterFn(value, opt));
			} else {
				this.filteredOptions = [...options];
			}
			const valueCursor = getCursorForValue(this.focusedValue, this.filteredOptions);
			this.#cursor = findCursor(valueCursor, 0, this.filteredOptions);
			const focusedOption = this.filteredOptions[this.#cursor];
			if (focusedOption && !focusedOption.disabled) {
				this.focusedValue = focusedOption.value;
			} else {
				this.focusedValue = undefined;
			}
			if (!this.multiple) {
				if (this.focusedValue !== undefined) {
					this.toggleSelected(this.focusedValue);
				} else {
					this.deselectAll();
				}
			}
		}
	}

	// ── Async fetch scheduling ─────────────────────────────────────────────────

	#scheduleFetch(search: string): void {
		if (this.#debounceTimer !== null) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = null;
		}
		if (this.#debounceMs > 0) {
			this.#debounceTimer = setTimeout(() => {
				this.#debounceTimer = null;
				this.#executeFetch(search);
			}, this.#debounceMs);
		} else {
			this.#executeFetch(search);
		}
	}

	#executeFetch(search: string): void {
		// Clear retry timer (new user input supersedes any pending retry)
		if (this.#retryTimer !== null) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
		// Clear min-duration timer (new fetch supersedes pending application)
		if (this.#minDurationTimer !== null) {
			clearTimeout(this.#minDurationTimer);
			this.#minDurationTimer = null;
			this.#pendingResults = null;

		}

		// ── searchTooShort ───────────────────────────────────────────────────
		if (search.length > 0 && this.#minSearchLength > 0 && search.length < this.#minSearchLength) {
			this.#abortInFlight();
			this.filteredOptions = [];
			this.searchTooShort = true;
			this.loading = false;
			this.loadError = '';
			this.retryCount = 0;
			this.#renderIfActive();
			return;
		}
		this.searchTooShort = false;

		// ── Cache check ──────────────────────────────────────────────────────
		if (this.#cacheEnabled && this.#cache !== null && this.#cache.has(search)) {
			const cached = this.#cache.get(search)!;

			if (!this.#staleWhileRevalidate) {
				// Non-SWR cache hit: abort in-flight, serve cached immediately
				this.#abortInFlight();
				this.filteredOptions = [...cached];
				this.loading = false;
				this.loadError = '';
				this.retryCount = 0;
				this.#updateCursorAfterFilter();
				this.#renderIfActive();
				return;
			}
			// SWR: serve cached immediately, then fall through to start background refetch
			this.filteredOptions = [...cached];
			this.loadError = '';
			this.retryCount = 0;
			this.#updateCursorAfterFilter();
			// Continue to start background fetch (loading will be set to true below)
		}

		// ── Start new fetch ──────────────────────────────────────────────────
		if (this.#abortController !== null) {
			this.#abortController.abort();
		}
		const controller = new AbortController();
		this.#abortController = controller;

		const fetchId = ++this.#fetchId;
		this.#activeFetchId = fetchId;
		this.loading = true;
		this.#fetchStartTime = Date.now();

		this.#renderIfActive();

		const result = (this.#options as AsyncOptionsResolver<T>)(search, {
			signal: controller.signal,
		});

		(result as Promise<T[]>).then(
			(data) => this.#onFetchSuccess(fetchId, search, data),
			(err: unknown) => this.#onFetchError(fetchId, search, err)
		);
	}

	#onFetchSuccess(fetchId: number, search: string, data: T[]): void {
		if (fetchId !== this.#activeFetchId) return; // stale

		// ── loadingMinDuration ───────────────────────────────────────────────
		if (this.#loadingMinDuration > 0) {
			const elapsed = Date.now() - this.#fetchStartTime;
			const remaining = this.#loadingMinDuration - elapsed;
			if (remaining > 0) {
				this.#pendingFetchId = fetchId;
				this.#pendingResults = data;

				this.#minDurationTimer = setTimeout(() => {
					this.#minDurationTimer = null;
					// Apply only if still the active fetch
					if (this.#pendingFetchId === this.#activeFetchId) {
						this.#applyFetchResults(fetchId, search, this.#pendingResults!);
					}
					this.#pendingResults = null;
		
				}, remaining);
				return;
			}
		}

		this.#applyFetchResults(fetchId, search, data);
	}

	#applyFetchResults(fetchId: number, search: string, data: T[]): void {
		if (fetchId !== this.#activeFetchId) return; // stale (race with min-duration timer)

		// Store in cache
		if (this.#cacheEnabled && this.#cache !== null) {
			this.#addToCache(search, data);
		}

		this.filteredOptions = data;
		this.loading = false;
		this.loadError = '';
		this.retryCount = 0;
		this.#activeFetchId = 0;
		this.#abortController = null;
		this.#updateCursorAfterFilter();
		this.#renderIfActive();
	}

	#onFetchError(fetchId: number, search: string, err: unknown): void {
		if (fetchId !== this.#activeFetchId) return; // stale

		// AbortError: silently ignore
		if (err instanceof Error && err.name === 'AbortError') {
			this.loading = false;
			this.#activeFetchId = 0;
			this.#abortController = null;
			this.#renderIfActive();
			return;
		}

		// Other error
		if (this.retryCount < this.#maxRetries) {
			this.retryCount++;
			const delay =
				this.#retryBackoff === 'exponential'
					? this.#retryDelay * Math.pow(2, this.retryCount - 1)
					: this.#retryDelay;
			// Keep loading=true during retries
			this.#renderIfActive();
			this.#retryTimer = setTimeout(() => {
				this.#retryTimer = null;
				if (fetchId === this.#activeFetchId) {
					// Retry the same search
					this.#executeFetchForRetry(search, fetchId);
				}
			}, delay);
			return;
		}

		// Retries exhausted
		const message =
			err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error';
		this.loadError = message;
		this.loading = false;
		this.#activeFetchId = 0;
		this.#abortController = null;

		if (this.#fallbackOptions.length > 0) {
			this.filteredOptions = [...this.#fallbackOptions];
		} else {
			this.filteredOptions = [];
		}

		this.#updateCursorAfterFilter();
		this.#renderIfActive();
	}

	/** Retry a fetch for the same search, keeping the same fetchId (so stale detection works). */
	#executeFetchForRetry(search: string, originalFetchId: number): void {
		if (originalFetchId !== this.#activeFetchId) return; // aborted during retry delay

		// Abort previous controller and create new one (new signal for the retry)
		if (this.#abortController !== null) {
			this.#abortController.abort();
		}
		const controller = new AbortController();
		this.#abortController = controller;

		// Reuse the same activeFetchId — new signal, same fetch epoch
		const fetchId = ++this.#fetchId;
		this.#activeFetchId = fetchId;
		this.#fetchStartTime = Date.now();

		const result = (this.#options as AsyncOptionsResolver<T>)(search, {
			signal: controller.signal,
		});

		(result as Promise<T[]>).then(
			(data) => this.#onFetchSuccess(fetchId, search, data),
			(err: unknown) => this.#onFetchError(fetchId, search, err)
		);
	}

	// ── Helpers ────────────────────────────────────────────────────────────────

	#abortInFlight(): void {
		if (this.#abortController !== null) {
			this.#abortController.abort();
			this.#abortController = null;
		}
		this.#activeFetchId = 0;
	}

	#renderIfActive(): void {
		if (this.state !== 'initial') {
			this._requestRender();
		}
	}

	#cleanup(): void {
		// Abort any in-flight fetch
		this.#abortInFlight();
		// Clear all timers
		if (this.#debounceTimer !== null) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = null;
		}
		if (this.#minDurationTimer !== null) {
			clearTimeout(this.#minDurationTimer);
			this.#minDurationTimer = null;
		}
		if (this.#retryTimer !== null) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
		// Reset transient async state
		this.loading = false;
		this.loadError = '';
		this.searchTooShort = false;
		this.retryCount = 0;
		this.#pendingResults = null;

	}

	#addToCache(search: string, results: T[]): void {
		if (!this.#cache) return;
		// Update existing entry (move to end for LRU)
		if (this.#cache.has(search)) {
			this.#cache.delete(search);
		} else {
			// Evict oldest if at capacity
			while (this.#cache.size >= this.#maxCacheSize) {
				const firstKey = this.#cache.keys().next().value;
				if (firstKey !== undefined) {
					this.#cache.delete(firstKey);
				} else {
					break;
				}
			}
		}
		this.#cache.set(search, results);
	}

	#updateCursorAfterFilter(): void {
		const valueCursor = getCursorForValue(this.focusedValue, this.filteredOptions);
		this.#cursor = findCursor(valueCursor, 0, this.filteredOptions);
		const focusedOption = this.filteredOptions[this.#cursor];
		if (focusedOption && !focusedOption.disabled) {
			this.focusedValue = focusedOption.value;
		} else {
			this.focusedValue = undefined;
		}
		if (!this.multiple) {
			if (this.focusedValue !== undefined) {
				this.selectedValues = [this.focusedValue];
			} else {
				this.selectedValues = [];
			}
		}
	}

	deselectAll() {
		this.selectedValues = [];
	}
}
