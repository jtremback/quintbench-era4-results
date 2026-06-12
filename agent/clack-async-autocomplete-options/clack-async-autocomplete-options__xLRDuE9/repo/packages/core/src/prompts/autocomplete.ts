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

/** Resolver passed to async options functions */
export interface AsyncOptionsResolver {
	signal: AbortSignal;
}

/** Options function signatures */
type SyncOptionsFunction<T extends OptionLike> = (this: AutocompletePrompt<T>) => T[];
type AsyncOrSyncSearchFunction<T extends OptionLike> = (
	search: string,
	opts: AsyncOptionsResolver
) => T[] | Promise<T[]>;

type RetryBackoff = 'linear' | 'exponential';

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
	options:
		| T[]
		| SyncOptionsFunction<T>
		| AsyncOrSyncSearchFunction<T>;
	filter?: FilterFunction<T>;
	multiple?: boolean;
	/**
	 * When set (non-empty), pressing Tab with no input fills the field with this value
	 * and runs the normal filter/selection logic so the user can confirm with Enter.
	 * Tab only fills the input when the placeholder matches at least one option under
	 * the prompt's filter (so the value remains selectable).
	 */
	placeholder?: string;
	/** Debounce delay in ms for async options fetching (default: 150) */
	debounceMs?: number;
	/** Minimum search length before fetching; empty string always fetches */
	minSearchLength?: number;
	/** Maximum number of retries on fetch failure */
	maxRetries?: number;
	/** Delay between retries in ms (default: 300) */
	retryDelay?: number;
	/** Retry delay strategy: 'linear' (default) or 'exponential' */
	retryBackoff?: RetryBackoff;
	/** Enable result caching */
	cacheResults?: boolean;
	/** Maximum cache size (default: 50) */
	maxCacheSize?: number;
	/** Serve stale cache results while re-fetching in background (requires cacheResults) */
	staleWhileRevalidate?: boolean;
	/** Fallback options to display when all retries are exhausted */
	fallbackOptions?: T[];
	/** Minimum time in ms to keep loading=true (0 = disabled) */
	loadingMinDuration?: number;
}

type AsyncMode = 'sync' | 'sync-search' | 'async' | 'undetected';

export default class AutocompletePrompt<T extends OptionLike> extends Prompt<
	T['value'] | T['value'][]
> {
	filteredOptions: T[];
	multiple: boolean;
	isNavigating = false;
	selectedValues: Array<T['value']> = [];

	/** True while an async fetch is in-flight */
	loading = false;
	/** Set to an error string if the fetch failed (null otherwise) */
	loadError: string | null = null;
	/** True when input is non-empty but shorter than minSearchLength */
	searchTooShort = false;
	/** Number of retry attempts for the current search */
	retryCount = 0;

	focusedValue: T['value'] | undefined;
	#cursor = 0;
	#lastUserInput = '';
	#filterFn: FilterFunction<T>;
	#options: T[] | SyncOptionsFunction<T> | AsyncOrSyncSearchFunction<T>;
	#placeholder: string | undefined;

	// Async state
	#asyncMode: AsyncMode = 'sync';
	#fetchCounter = 0;
	#activeFetchId = 0;
	#abortController: AbortController | null = null;
	#debounceTimer: ReturnType<typeof setTimeout> | null = null;
	#minDurationTimer: ReturnType<typeof setTimeout> | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#fetchStartTime = 0;
	#cache: Map<string, T[]> | null = null;

	// Config
	#debounceMs: number;
	#minSearchLength: number;
	#maxRetries: number;
	#retryDelay: number;
	#retryBackoff: RetryBackoff;
	#maxCacheSize: number;
	#staleWhileRevalidate: boolean;
	#fallbackOptions: T[];
	#loadingMinDuration: number;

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
		// For async/new-sync/undetected modes, filteredOptions is the source of truth
		// Never call the function from the getter in these modes (would trigger async calls)
		if (this.#asyncMode !== 'sync') {
			return this.filteredOptions;
		}
		if (typeof this.#options === 'function') {
			return (this.#options as SyncOptionsFunction<T>).call(this);
		}
		return this.#options as T[];
	}

	constructor(opts: AutocompleteOptions<T>) {
		super(opts);

		this.#options = opts.options;
		this.#placeholder = opts.placeholder;
		this.multiple = opts.multiple === true;
		this.#filterFn = opts.filter ?? defaultFilter;

		// Async config
		this.#debounceMs = opts.debounceMs ?? 150;
		this.#minSearchLength = opts.minSearchLength ?? 0;
		this.#maxRetries = opts.maxRetries ?? 0;
		this.#retryDelay = opts.retryDelay ?? 300;
		this.#retryBackoff = opts.retryBackoff ?? 'linear';
		this.#maxCacheSize = opts.maxCacheSize ?? 50;
		this.#staleWhileRevalidate = opts.staleWhileRevalidate === true;
		this.#fallbackOptions = opts.fallbackOptions ?? [];
		this.#loadingMinDuration = opts.loadingMinDuration ?? 0;

		if (opts.cacheResults) {
			this.#cache = new Map<string, T[]>();
		}

		// Initialize filteredOptions
		if (Array.isArray(opts.options)) {
			this.#asyncMode = 'sync';
			this.filteredOptions = [...opts.options];
		} else if (typeof opts.options === 'function') {
			const fn = opts.options as Function;
			if (fn.length === 0) {
				// Zero-param function: probe to detect sync vs async
				const probe: T[] | Promise<T[]> = fn.call(this);
				if (probe && typeof (probe as any).then === 'function') {
					// Zero-param async function detected
					// Suppress the probe result — the real first fetch happens on user input
					(probe as Promise<T[]>).then(() => {}, () => {});
					this.#asyncMode = 'async';
					this.filteredOptions = [];
				} else {
					// Old-style zero-param sync function
					this.#asyncMode = 'sync';
					this.filteredOptions = [...(probe as T[])];
				}
			} else {
				// Non-zero arity: new-style function (sync or async with search arg)
				// Detect async on first user input
				this.#asyncMode = 'undetected';
				this.filteredOptions = [];
			}
		} else {
			this.filteredOptions = [];
		}

		let initialValues: unknown[] | undefined;
		if (opts.initialValue && Array.isArray(opts.initialValue)) {
			if (this.multiple) {
				initialValues = opts.initialValue;
			} else {
				initialValues = opts.initialValue.slice(0, 1);
			}
		} else {
			if (!this.multiple && this.filteredOptions.length > 0) {
				initialValues = [this.filteredOptions[0].value];
			}
		}

		if (initialValues && this.filteredOptions.length > 0) {
			for (const selectedValue of initialValues) {
				const selectedIndex = this.filteredOptions.findIndex(
					(opt) => opt.value === selectedValue
				);
				if (selectedIndex !== -1) {
					this.toggleSelected(selectedValue);
					this.#cursor = selectedIndex;
				}
			}
		}

		this.focusedValue = this.filteredOptions[this.#cursor]?.value;

		// For async modes: use a sentinel so the first empty-string input
		// event triggers a fetch (not skipped as a no-op duplicate)
		if (this.#asyncMode !== 'sync') {
			this.#lastUserInput = ' ';
			// Auto-trigger initial empty-string fetch when the prompt becomes active
			this.once('beforePrompt', () => {
				// Only trigger if the user has not yet typed anything
				if (this.userInput === '' && this.#lastUserInput === ' ') {
					this.#onUserInputChanged('');
				}
			});
		}

		this.on('key', (char, key) => this.#onKey(char, key));
		this.on('userInput', (value) => this.#onUserInputChanged(value));
		// Clean up async state when prompt closes
		this.on('finalize', () => this.#clearAsyncState());
	}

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

		// Tab with empty input and placeholder: fill input with placeholder to trigger autocomplete
		// Only when the placeholder matches at least one (non-disabled) option so the value remains selectable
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

		// Start navigation mode with up/down arrows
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

	deselectAll() {
		this.selectedValues = [];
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

	#updateCursor(newOptions: T[]) {
		const valueCursor = getCursorForValue(this.focusedValue, newOptions);
		this.#cursor = findCursor(valueCursor, 0, newOptions);
		const focusedOption = newOptions[this.#cursor];
		if (focusedOption && !focusedOption.disabled) {
			this.focusedValue = focusedOption.value;
		} else {
			this.focusedValue = undefined;
		}
	}

	/** Call this to trigger a re-render from async callbacks.
	 * Only triggers when the prompt is active (not during construction or after close). */
	#triggerRender() {
		if (this.state === 'initial' || this.state === 'submit' || this.state === 'cancel') return;
		(this as any).render();
	}

	/** Abort in-flight fetch and clear all timers. Does NOT reset loading. */
	#cancelInFlight() {
		clearTimeout(this.#debounceTimer as any);
		clearTimeout(this.#minDurationTimer as any);
		clearTimeout(this.#retryTimer as any);
		this.#debounceTimer = null;
		this.#minDurationTimer = null;
		this.#retryTimer = null;
		const ac = this.#abortController;
		this.#abortController = null;
		this.#activeFetchId = 0; // invalidate any in-flight result
		ac?.abort();
	}

	/** Reset all transient async state (call on close/submit/cancel) */
	#clearAsyncState() {
		this.#cancelInFlight();
		this.loading = false;
		this.loadError = null;
		this.searchTooShort = false;
		this.retryCount = 0;
	}

	/** Get cache key for a search string */
	#cacheKey(search: string): string {
		return search;
	}

	/** Check cache; returns undefined on miss, T[] on hit */
	#checkCache(search: string): T[] | undefined {
		if (!this.#cache) return undefined;
		return this.#cache.get(this.#cacheKey(search));
	}

	/** Store result in cache with LRU eviction */
	#setCache(search: string, result: T[]) {
		if (!this.#cache) return;
		const key = this.#cacheKey(search);
		if (this.#cache.has(key)) {
			this.#cache.delete(key); // refresh LRU
		}
		this.#cache.set(key, result);
		// Evict oldest entries
		while (this.#cache.size > this.#maxCacheSize) {
			this.#cache.delete(this.#cache.keys().next().value!);
		}
	}

	/** Apply fetched options to the UI */
	#applyResult(options: T[], fetchId: number) {
		// Guard: must still be the active fetch
		if (fetchId !== this.#activeFetchId) return;
		if (this.state === 'submit' || this.state === 'cancel') return;

		this.filteredOptions = options;
		this.loading = false;
		this.loadError = null;
		this.retryCount = 0;
		this.searchTooShort = false;

		this.#updateCursor(options);
		if (!this.multiple) {
			if (this.focusedValue !== undefined) {
				this.toggleSelected(this.focusedValue);
			} else {
				this.deselectAll();
			}
		}
		this.#triggerRender();
	}

	/** Start the async fetch for the given search string (called after debounce) */
	#startFetch(search: string) {
		// Abort any in-flight fetch
		const oldAc = this.#abortController;
		oldAc?.abort();

		// Create new controller
		const ac = new AbortController();
		this.#abortController = ac;
		this.#fetchCounter++;
		const fetchId = this.#fetchCounter;
		this.#activeFetchId = fetchId;

		this.loading = true;
		this.loadError = null;
		this.retryCount = 0;
		this.#fetchStartTime = Date.now();

		this.#triggerRender();
		this.#doFetch(search, fetchId, 0, ac);
	}

	/** Execute a fetch (possibly a retry) */
	#doFetch(search: string, fetchId: number, attempt: number, ac: AbortController) {
		if (fetchId !== this.#activeFetchId) return;

		const fn = this.#options as AsyncOrSyncSearchFunction<T>;
		let resultOrPromise: T[] | Promise<T[]>;

		try {
			resultOrPromise = fn.call(this as any, search, { signal: ac.signal });
		} catch (err: any) {
			// Synchronous throw
			this.#handleFetchError(err, search, fetchId, attempt);
			return;
		}

		// Check if thenable (async detection on first undetected call)
		if (resultOrPromise && typeof (resultOrPromise as any).then === 'function') {
			if (this.#asyncMode === 'undetected') {
				this.#asyncMode = 'async';
			}
			// Await the already-obtained Promise — this IS the fetch
			(resultOrPromise as Promise<T[]>).then(
				(options: T[]) => {
					this.#onFetchSuccess(options, search, fetchId);
				},
				(err: any) => {
					this.#handleFetchError(err, search, fetchId, attempt);
				}
			);
		} else {
			// Sync result
			if (this.#asyncMode === 'undetected') {
				this.#asyncMode = 'sync-search';
			}
			// Apply immediately
			const options = resultOrPromise as T[];
			this.#onFetchSuccess(options, search, fetchId);
		}
	}

	/** Handle a successful fetch result */
	#onFetchSuccess(options: T[], search: string, fetchId: number) {
		if (fetchId !== this.#activeFetchId) return;
		if (this.state === 'submit' || this.state === 'cancel') return;

		// Cache the result
		if (this.#cache) {
			this.#setCache(search, options);
		}

		const startTime = this.#fetchStartTime;
		const applyNow = () => {
			this.#applyResult(options, fetchId);
		};

		if (this.#loadingMinDuration > 0) {
			const elapsed = Date.now() - startTime;
			const remaining = this.#loadingMinDuration - elapsed;
			if (remaining > 0) {
				clearTimeout(this.#minDurationTimer as any);
				this.#minDurationTimer = setTimeout(() => {
					this.#minDurationTimer = null;
					if (fetchId !== this.#activeFetchId) return;
					applyNow();
				}, remaining);
				return;
			}
		}

		applyNow();
	}

	/** Handle a fetch error: retry or set loadError */
	#handleFetchError(err: any, search: string, fetchId: number, attempt: number) {
		if (fetchId !== this.#activeFetchId) return;
		if (this.state === 'submit' || this.state === 'cancel') return;

		if (err && err.name === 'AbortError') {
			// Silent: clear loading, no error
			this.loading = false;
			this.#triggerRender();
			return;
		}

		if (attempt < this.#maxRetries) {
			// Retry
			this.retryCount = attempt + 1;
			const delay =
				this.#retryBackoff === 'exponential'
					? this.#retryDelay * Math.pow(2, attempt)
					: this.#retryDelay;

			this.#retryTimer = setTimeout(() => {
				this.#retryTimer = null;
				if (fetchId !== this.#activeFetchId) return;

				// Start a new fetch (new id) for retry
				const newAc = new AbortController();
				this.#abortController = newAc;
				this.#fetchCounter++;
				const newFetchId = this.#fetchCounter;
				this.#activeFetchId = newFetchId;
				// loading stays true

				this.#doFetch(search, newFetchId, attempt + 1, newAc);
			}, delay);
		} else {
			// Exhausted retries
			this.loading = false;
			this.loadError = err instanceof Error ? err.message : String(err);
			this.filteredOptions = [...this.#fallbackOptions];
			this.#triggerRender();
		}
	}

	#onUserInputChanged(value: string): void {
		if (value === this.#lastUserInput) return;
		this.#lastUserInput = value;

		const mode = this.#asyncMode;

		// --- Static array or old-style sync zero-param function ---
		if (mode === 'sync') {
			const allOptions = Array.isArray(this.#options)
				? (this.#options as T[])
				: (this.#options as SyncOptionsFunction<T>).call(this);

			if (value) {
				this.filteredOptions = allOptions.filter((opt) => this.#filterFn(value, opt));
			} else {
				this.filteredOptions = [...allOptions];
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
			return;
		}

		// --- New-style sync-with-search function (detected on first call) ---
		if (mode === 'sync-search') {
			const allOptions = (this.#options as AsyncOrSyncSearchFunction<T>).call(
				this as any,
				value,
				{ signal: new AbortController().signal }
			) as T[];

			this.filteredOptions = allOptions;
			this.#updateCursor(allOptions);
			if (!this.multiple) {
				if (this.focusedValue !== undefined) {
					this.toggleSelected(this.focusedValue);
				} else {
					this.deselectAll();
				}
			}
			return;
		}

		// --- Async mode (or undetected = first call to new-style function) ---

		// Handle minSearchLength: empty always fetches, short input suppresses fetch
		if (this.#minSearchLength > 0 && value.length > 0 && value.length < this.#minSearchLength) {
			// Abort any in-flight fetch (entering searchTooShort invalidates it)
			this.#cancelInFlight();
			this.loading = false;
			this.searchTooShort = true;
			this.filteredOptions = [];
			this.#updateCursor([]);
			this.deselectAll();
			return;
		}

		// Clear searchTooShort when input is long enough or empty
		this.searchTooShort = false;

		// Check cache (non-SWR: abort in-flight and apply immediately)
		const cached = this.#checkCache(value);
		if (cached !== undefined && !this.#staleWhileRevalidate) {
			this.#cancelInFlight();
			this.loading = false;
			this.filteredOptions = cached;
			this.#updateCursor(cached);
			if (!this.multiple) {
				if (this.focusedValue !== undefined) {
					this.toggleSelected(this.focusedValue);
				} else {
					this.deselectAll();
				}
			}
			return;
		}

		// Abort previous debounce timer (start new one)
		clearTimeout(this.#debounceTimer as any);
		this.#debounceTimer = null;

		if (cached !== undefined && this.#staleWhileRevalidate) {
			// SWR: abort any previous in-flight fetch, serve cached result immediately,
			// then start background refetch
			this.#cancelInFlight();
			this.loading = false;
			this.filteredOptions = cached;
			this.#updateCursor(cached);
			if (!this.multiple) {
				if (this.focusedValue !== undefined) {
					this.toggleSelected(this.focusedValue);
				} else {
					this.deselectAll();
				}
			}
			// Start background fetch (loading=true for background)
			this.#debounceTimer = setTimeout(() => {
				this.#debounceTimer = null;
				this.#startFetch(value);
			}, this.#debounceMs);
			return;
		}

		// Normal fetch with debounce
		this.#debounceTimer = setTimeout(() => {
			this.#debounceTimer = null;
			this.#startFetch(value);
		}, this.#debounceMs);
	}

	/** Clears the results cache */
	clearCache() {
		this.#cache?.clear();
	}
}



