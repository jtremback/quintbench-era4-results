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

/** Async resolver: receives the current search string and an AbortSignal. */
export type AsyncOptionsFn<T extends OptionLike> = (
	search: string,
	opts: { signal: AbortSignal }
) => Promise<T[]>;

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
	/** Static array, sync function, or async resolver. */
	options: T[] | ((this: AutocompletePrompt<T>) => T[]) | AsyncOptionsFn<T>;
	filter?: FilterFunction<T>;
	multiple?: boolean;
	/**
	 * When set (non-empty), pressing Tab with no input fills the field with this value
	 * and runs the normal filter/selection logic so the user can confirm with Enter.
	 * Tab only fills the input when the placeholder matches at least one option under
	 * the prompt's filter (so the value remains selectable).
	 */
	placeholder?: string;

	// ─── Async options ────────────────────────────────────────────────

	/**
	 * Debounce delay in milliseconds before sending a fetch request.
	 * Defaults to 200 ms.
	 */
	debounceMs?: number;
	/**
	 * Cache fetched results keyed by search string.
	 * `clearCache()` removes all entries.
	 */
	cacheResults?: boolean;
	/** Maximum number of cache entries before the oldest is evicted. Defaults to 50. */
	maxCacheSize?: number;
	/**
	 * Minimum search string length to trigger a fetch.
	 * Empty string always fetches regardless of this setting.
	 */
	minSearchLength?: number;
	/** Maximum number of retry attempts on error. Defaults to 0 (no retries). */
	maxRetries?: number;
	/** Delay in milliseconds between retries. Defaults to 1000. */
	retryDelay?: number;
	/** Backoff strategy: 'linear' (constant delay) or 'exponential' (doubles each attempt). */
	retryBackoff?: 'linear' | 'exponential';
	/**
	 * Serve cached results immediately while revalidating in the background.
	 * Requires cacheResults to be true.
	 */
	staleWhileRevalidate?: boolean;
	/** Options to show when all retries are exhausted and loadError is set. */
	fallbackOptions?: T[];
	/**
	 * Keep loading true for at least this many milliseconds after a fetch starts,
	 * deferring result application until the duration has elapsed.
	 * Defaults to 0 (no minimum).
	 */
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
	#rawOptions: T[] | ((this: AutocompletePrompt<T>) => T[]) | AsyncOptionsFn<T>;
	#placeholder: string | undefined;

	// ─── Async state (public) ────────────────────────────────────────
	/** True while an async fetch is in flight. */
	loading = false;
	/** Error message after all retries are exhausted. Cleared on next fetch. */
	loadError: string | undefined = undefined;
	/** True when the input is non-empty but shorter than minSearchLength. */
	searchTooShort = false;
	/** Current retry attempt number (0 when not retrying). */
	retryCount = 0;

	// ─── Async internals ─────────────────────────────────────────────
	/** null = not yet detected; false = sync; true = async */
	#isAsync: boolean | null = null;
	/** Generation counter – incremented on every new fetch or abort to invalidate stale results. */
	#fetchGen = 0;
	#inflightController: AbortController | null = null;
	#debounceTimer: ReturnType<typeof setTimeout> | null = null;
	#minDurationTimer: ReturnType<typeof setTimeout> | null = null;
	#debounceMs: number;
	#minSearchLength: number;
	#maxRetries: number;
	#retryDelay: number;
	#retryBackoff: 'linear' | 'exponential';
	#staleWhileRevalidate: boolean;
	#fallbackOptions: T[] | undefined;
	#loadingMinDuration: number;
	#cacheEnabled: boolean;
	#maxCacheSize: number;
	#cache: Map<string, T[]> | null = null;
	/** Set to true once the initial search has been scheduled so prompt() doesn't double-fire. */
	#initialSearchTriggered = false;
	/** Stored initialValue for function-based options (applied after first sync detection). */
	#pendingInitialValue: unknown[] | undefined;
	/** Lookup map of value → option, populated by every fetch result for correct submit labels. */
	#optionLookup: Map<unknown, T> = new Map();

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

	/**
	 * Returns all options.
	 * - Static array: returns the array.
	 * - Sync function (detected): calls the function (uses `this` as context).
	 * - Async function or not yet detected: returns the currently loaded `filteredOptions`.
	 */
	get options(): T[] {
		if (typeof this.#rawOptions !== 'function') {
			return this.#rawOptions as T[];
		}
		if (this.#isAsync === false) {
			return (this.#rawOptions as (this: AutocompletePrompt<T>) => T[]).call(this);
		}
		// Async or not yet detected: return currently known options
		return this.filteredOptions;
	}

	/** Clear the results cache. */
	clearCache(): void {
		if (this.#cacheEnabled) {
			this.#cache = new Map();
		}
	}

	constructor(opts: AutocompleteOptions<T>) {
		super(opts);

		this.#rawOptions = opts.options;
		this.#placeholder = opts.placeholder;
		this.multiple = opts.multiple === true;
		this.#filterFn = opts.filter ?? defaultFilter;

		// Async configuration
		this.#debounceMs = opts.debounceMs ?? 200;
		this.#minSearchLength = opts.minSearchLength ?? 0;
		this.#maxRetries = opts.maxRetries ?? 0;
		this.#retryDelay = opts.retryDelay ?? 1000;
		this.#retryBackoff = opts.retryBackoff ?? 'linear';
		this.#staleWhileRevalidate = opts.staleWhileRevalidate ?? false;
		this.#fallbackOptions = opts.fallbackOptions;
		this.#loadingMinDuration = opts.loadingMinDuration ?? 0;
		this.#cacheEnabled = opts.cacheResults ?? false;
		this.#maxCacheSize = opts.maxCacheSize ?? 50;
		if (this.#cacheEnabled) {
			this.#cache = new Map();
		}

		if (typeof opts.options !== 'function') {
			// Static array: initialize filteredOptions and cursor immediately
			const options = opts.options as T[];
			this.filteredOptions = [...options];
			this.#isAsync = false;
			this.#initializeSelectionAndCursor(opts, options);
		} else {
			// Function (sync or async): do NOT call it here.
			// Detection (thenable check) happens on the first #startFetch call.
			// This avoids double-fetch and unhandled-rejection from probe calls.
			this.filteredOptions = [];
			this.#isAsync = null; // unknown until first fetch
			// Store initialValue so we can apply it after sync detection in #startFetch
			if (opts.initialValue && Array.isArray(opts.initialValue)) {
				this.#pendingInitialValue = this.multiple
					? opts.initialValue
					: opts.initialValue.slice(0, 1);
			}
		}

		// Cleanup on finalize (submit / cancel / close)
		this.on('finalize', () => this.#cleanupAsync());
		this.on('key', (char, key) => this.#onKey(char, key));
		this.on('userInput', (value) => this.#onUserInputChanged(value));
	}

	/** Set up initial selectedValues and cursor position from opts.initialValue. */
	#initializeSelectionAndCursor(
		opts: AutocompleteOptions<T>,
		options: T[]
	): void {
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

		this.focusedValue = options[this.#cursor]?.value;
	}

	/**
	 * Override prompt() to trigger the initial async fetch for empty input.
	 * (When initialUserInput is provided, the 'userInput' event already triggers a search;
	 *  for the default empty-input case we must fire it manually.)
	 */
	public override prompt() {
		const result = super.prompt();
		// Trigger initial search for function-based options if not already triggered
		// (initialUserInput path already fires via the 'userInput' event inside super.prompt())
		if (typeof this.#rawOptions === 'function' && !this.#initialSearchTriggered) {
			this.#scheduleSearch(this.userInput);
		}
		return result;
	}

	// ─── Async helpers ────────────────────────────────────────────────

	/** Abort the in-flight fetch, increment the generation counter (invalidates pending results), reset loading. */
	#abortInflight(): void {
		if (this.#inflightController) {
			this.#inflightController.abort();
			this.#inflightController = null;
		}
		if (this.#minDurationTimer) {
			clearTimeout(this.#minDurationTimer);
			this.#minDurationTimer = null;
		}
		this.#fetchGen++; // invalidate any pending result
		this.loading = false;
	}

	/** Clean up all async state when the prompt closes. */
	#cleanupAsync(): void {
		this.#abortInflight();
		if (this.#debounceTimer) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = null;
		}
		this.loading = false;
		this.loadError = undefined;
		this.searchTooShort = false;
		this.retryCount = 0;
	}

	/** Add a result to the cache, evicting the oldest entry if at capacity. */
	#setCacheEntry(search: string, options: T[]): void {
		if (!this.#cache) return;
		if (this.#cache.size >= this.#maxCacheSize) {
			const firstKey = this.#cache.keys().next().value;
			if (firstKey !== undefined) {
				this.#cache.delete(firstKey);
			}
		}
		this.#cache.set(search, options);
	}

	/** Recalculate cursor and focusedValue after filteredOptions changes. */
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
				this.toggleSelected(this.focusedValue);
			} else {
				this.deselectAll();
			}
		}
	}

	/** Apply a sync filter and re-render. */
	#applySyncFilter(search: string): void {
		const allOptions = this.options; // calls sync fn or returns static array
		if (search) {
			this.filteredOptions = allOptions.filter((opt) => this.#filterFn(search, opt));
		} else {
			this.filteredOptions = [...allOptions];
		}
		this.#updateCursorAfterFilter();
		if (this.state !== 'initial') {
			this.render();
		}
	}

	/**
	 * Schedule a search with debounce.
	 * Handles: minSearchLength, cache hits (incl. SWR), debounce timer.
	 */
	#scheduleSearch(search: string): void {
		this.#initialSearchTriggered = true;

		// ── minSearchLength guard ──────────────────────────────────────
		if (search !== '' && this.#minSearchLength > 0 && search.length < this.#minSearchLength) {
			// Abort any in-flight fetch and reset retry state (Quint model insight)
			this.#abortInflight();
			if (this.#debounceTimer) {
				clearTimeout(this.#debounceTimer);
				this.#debounceTimer = null;
			}
			this.retryCount = 0;
			this.filteredOptions = [];
			this.searchTooShort = true;
			this.loading = false;
			if (this.state !== 'initial') {
				this.render();
			}
			return;
		}
		this.searchTooShort = false;

		// ── Fast path: confirmed sync ──────────────────────────────────
		if (this.#isAsync === false) {
			this.#applySyncFilter(search);
			return;
		}

		// ── Cache check ────────────────────────────────────────────────
		if (this.#cacheEnabled && this.#cache) {
			const cached = this.#cache.get(search);
			if (cached !== undefined) {
				if (this.#staleWhileRevalidate) {
					// Serve cached immediately, then background-refetch
					this.#abortInflight();
					this.retryCount = 0; // reset retry count (Quint model insight)
					this.filteredOptions = [...cached];
					this.#updateCursorAfterFilter();
					this.loading = true; // loading=true during background fetch
					if (this.state !== 'initial') {
						this.render();
					}
					// Start background fetch (don't await – it's background)
					void this.#startFetch(search);
					return;
				}
				// Non-SWR cache hit: abort inflight, serve immediately, reset retry state
				this.#abortInflight();
				this.retryCount = 0; // Quint model insight: reset on cache hit abort
				this.filteredOptions = [...cached];
				this.#updateCursorAfterFilter();
				this.loading = false;
				if (this.state !== 'initial') {
					this.render();
				}
				return;
			}
		}

		// ── Debounce then fetch ────────────────────────────────────────
		if (this.#debounceTimer) {
			clearTimeout(this.#debounceTimer);
		}
		// Use 0ms for the detection call so sync functions respond immediately;
		// after detection, async functions use the configured debounceMs.
		const debounceDuration = this.#isAsync === null ? 0 : this.#debounceMs;
		this.#debounceTimer = setTimeout(() => {
			this.#debounceTimer = null;
			void this.#startFetch(search);
		}, debounceDuration);
	}

	/**
	 * Perform the async fetch with generation-counter stale-result discarding,
	 * AbortError handling, retry logic, and loadingMinDuration support.
	 */
	async #startFetch(search: string): Promise<void> {
		// Abort any previous in-flight fetch (increments generation counter)
		this.#abortInflight();

		const controller = new AbortController();
		this.#inflightController = controller;
		// Capture our generation AFTER aborting the previous (which incremented it)
		const gen = this.#fetchGen;
		this.loading = true;
		// Immediately re-render to show loading state
		if (this.state !== 'initial') {
			this.render();
		}

		const fn = this.#rawOptions as Function;
		const startTime = this.#loadingMinDuration > 0 ? Date.now() : 0;

		for (let attempt = 0; ; attempt++) {
			if (controller.signal.aborted || gen !== this.#fetchGen) return;

			try {
				let result: T[];

				if (this.#isAsync === null) {
					// ── Detection call (also serves as the first fetch) ──────
					const rawResult = fn.call(this, search, { signal: controller.signal });
					if (rawResult && typeof (rawResult as any).then === 'function') {
						// Confirmed async
						this.#isAsync = true;
						result = await (rawResult as Promise<T[]>);
					} else {
						// Confirmed sync – apply immediately and stop async path
						this.#isAsync = false;
						const syncOptions = rawResult as T[];
						if (gen !== this.#fetchGen || controller.signal.aborted) return;
						this.#inflightController = null;
						this.loading = false;
						this.retryCount = 0;
						if (search) {
							this.filteredOptions = syncOptions.filter((opt) =>
								this.#filterFn(search, opt)
							);
						} else {
							this.filteredOptions = [...syncOptions];
						}
						// Apply deferred initialValue/cursor for function-based sync options
						if (this.#pendingInitialValue) {
							for (const sv of this.#pendingInitialValue) {
								const si = this.filteredOptions.findIndex((opt) => opt.value === sv);
								if (si !== -1) {
									this.toggleSelected(sv);
									this.#cursor = si;
								}
							}
							this.#pendingInitialValue = undefined;
							const fo = this.filteredOptions[this.#cursor];
							this.focusedValue = fo && !fo.disabled ? fo.value : undefined;
						} else {
							this.#updateCursorAfterFilter();
						}
						if (this.state !== 'initial') {
							this.render();
						}
						return;
					}
				} else {
					result = await (fn as AsyncOptionsFn<T>)(search, { signal: controller.signal });
				}

				// ── Stale-result check ───────────────────────────────────
				if (gen !== this.#fetchGen || controller.signal.aborted) return;

				// ── loadingMinDuration ───────────────────────────────────
				if (this.#loadingMinDuration > 0) {
					const elapsed = Date.now() - startTime;
					const remaining = this.#loadingMinDuration - elapsed;
					if (remaining > 0) {
						await new Promise<void>((resolve) => {
							this.#minDurationTimer = setTimeout(resolve, remaining);
						});
						this.#minDurationTimer = null;
						if (gen !== this.#fetchGen || controller.signal.aborted) return;
					}
				}

				// ── Apply result ─────────────────────────────────────────
				this.#inflightController = null;
				this.loading = false;
				this.loadError = undefined;
				this.retryCount = 0;
				this.filteredOptions = result;

				// Update option lookup for submit-state label resolution
				for (const opt of result) {
					this.#optionLookup.set(opt.value, opt);
				}

				this.#updateCursorAfterFilter();

				if (this.#cacheEnabled) {
					this.#setCacheEntry(search, result);
				}

				if (this.state !== 'initial') {
					this.render();
				}
				return;
			} catch (err) {
				// ── AbortError: silently ignore ──────────────────────────
				if (
					controller.signal.aborted ||
					(err instanceof Error && err.name === 'AbortError')
				) {
					this.loading = false;
					return;
				}

				// ── Retry ────────────────────────────────────────────────
				if (attempt < this.#maxRetries) {
					this.retryCount = attempt + 1;
					const delay =
						this.#retryBackoff === 'exponential'
							? this.#retryDelay * 2 ** attempt
							: this.#retryDelay;
					await new Promise<void>((resolve) => setTimeout(resolve, delay));
					if (gen !== this.#fetchGen || controller.signal.aborted) return;
					// Re-render to show updated retryCount
					if (this.state !== 'initial') {
						this.render();
					}
					continue;
				}

				// ── Exhausted retries ─────────────────────────────────────
				if (gen !== this.#fetchGen || controller.signal.aborted) return;
				this.#inflightController = null;
				this.loading = false;
				this.loadError = err instanceof Error ? err.message : String(err);
				this.retryCount = 0;
				this.filteredOptions = this.#fallbackOptions ? [...this.#fallbackOptions] : [];
				this.#updateCursorAfterFilter();
				if (this.state !== 'initial') {
					this.render();
				}
				return;
			}
		}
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

	#onUserInputChanged(value: string): void {
		if (value !== this.#lastUserInput) {
			this.#lastUserInput = value;

			if (typeof this.#rawOptions !== 'function') {
				// Static array: sync filter, no debounce
				this.#applySyncFilter(value);
				return;
			}

			this.#scheduleSearch(value);
		}
	}

	/**
	 * Look up an option by its value.
	 * Searches filteredOptions first, then the historical lookup built from all fetched results.
	 */
	getOptionByValue(value: T['value']): T | undefined {
		const fromFiltered = this.filteredOptions.find((o) => o.value === value);
		if (fromFiltered) return fromFiltered;
		return this.#optionLookup.get(value) as T | undefined;
	}
}
