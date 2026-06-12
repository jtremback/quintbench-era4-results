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

/**
 * Async options resolver — receives the search string and an options object with an AbortSignal.
 * May return T[] synchronously or as a Promise.
 */
export type AsyncOptionsFunction<T extends OptionLike> = (
	search: string,
	opts: { signal: AbortSignal }
) => T[] | Promise<T[]>;

function isThenable(value: unknown): value is Promise<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Record<string, unknown>).then === 'function'
	);
}

function getCursorForValue<T extends OptionLike>(
	selected: T['value'] | undefined,
	items: T[]
): number {
	if (selected === undefined) {
		return 0;
	}
	const currLength = items.length;
	if (currLength === 0) {
		return 0;
	}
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
		| ((this: AutocompletePrompt<T>) => T[])
		| AsyncOptionsFunction<T>;
	filter?: FilterFunction<T>;
	multiple?: boolean;
	/**
	 * When set (non-empty), pressing Tab with no input fills the field with this value
	 * and runs the normal filter/selection logic so the user can confirm with Enter.
	 */
	placeholder?: string;
	/**
	 * Debounce delay in ms for async fetches. Defaults to 200.
	 */
	debounceMs?: number;
	/**
	 * Minimum search length before triggering a fetch (for non-empty inputs).
	 * Empty input always fetches. Defaults to 0.
	 */
	minSearchLength?: number;
	/**
	 * Maximum number of retry attempts on fetch failure. Defaults to 0 (no retries).
	 */
	maxRetries?: number;
	/**
	 * Base delay in ms between retries. Defaults to 1000.
	 */
	retryDelay?: number;
	/**
	 * Retry backoff strategy. 'linear' uses a constant delay; 'exponential' doubles each attempt.
	 * Defaults to 'linear'.
	 */
	retryBackoff?: 'linear' | 'exponential';
	/**
	 * Fallback options shown when all retries are exhausted and loadError is set.
	 */
	fallbackOptions?: T[];
	/**
	 * Whether to cache fetch results. Defaults to false.
	 */
	cacheResults?: boolean;
	/**
	 * Maximum number of entries to keep in the cache. Defaults to unlimited.
	 */
	maxCacheSize?: number;
	/**
	 * If true (requires cacheResults), serve cached results immediately while
	 * triggering a background refetch. loading is true during the background fetch.
	 */
	staleWhileRevalidate?: boolean;
	/**
	 * Minimum duration in ms that loading stays true after a fetch starts.
	 * Defaults to 0.
	 */
	loadingMinDuration?: number;
}

export default class AutocompletePrompt<T extends OptionLike> extends Prompt<
	T['value'] | T['value'][]
> {
	filteredOptions: T[] = [];
	multiple: boolean;
	isNavigating = false;
	selectedValues: Array<T['value']> = [];

	focusedValue: T['value'] | undefined;
	#cursor = 0;
	#lastUserInput = '';
	#filterFn: FilterFunction<T>;
	#options: T[] | ((search: string, opts: { signal: AbortSignal }) => T[] | Promise<T[]>);
	#placeholder: string | undefined;

	// Async state — public so render functions can read them
	loading = false;
	loadError: string | undefined = undefined;
	searchTooShort = false;
	retryCount = 0;

	// undefined = function options, mode not yet detected (before first input)
	// false = sync (static array or sync function confirmed)
	// true = async function confirmed
	#asyncOptionsDetected: boolean | undefined = undefined;
	#fetchSeq = 0;
	#currentController: AbortController | undefined = undefined;
	#debounceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	#retryTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	#minDurationTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	#fetchStartTime = 0;
	#pendingApply: (() => void) | undefined = undefined;

	// Async config
	#debounceMs: number;
	#minSearchLength: number;
	#maxRetries: number;
	#retryDelay: number;
	#retryBackoff: 'linear' | 'exponential';
	#fallbackOptions: T[] | undefined;
	#cacheResults: boolean;
	#maxCacheSize: number;
	#staleWhileRevalidate: boolean;
	#loadingMinDuration: number;
	#cache: Map<string, T[]> | undefined = undefined;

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
		// Async mode: filteredOptions hold the fetched results
		if (this.#asyncOptionsDetected === true) {
			return this.filteredOptions;
		}
		// Mode unknown (function not yet probed) — avoid calling potentially-async fn
		if (this.#asyncOptionsDetected === undefined) {
			return this.filteredOptions;
		}
		// Confirmed sync function
		if (typeof this.#options === 'function') {
			return (this.#options as (this: AutocompletePrompt<T>) => T[]).call(this);
		}
		// Static array
		return this.#options as T[];
	}

	/**
	 * Clears the results cache (if cacheResults is enabled).
	 */
	clearCache(): void {
		this.#cache?.clear();
	}

	constructor(opts: AutocompleteOptions<T>) {
		super(opts);

		this.#options = opts.options as (
			search: string,
			opts: { signal: AbortSignal }
		) => T[] | Promise<T[]>;
		this.#placeholder = opts.placeholder;
		this.multiple = opts.multiple === true;
		this.#filterFn = opts.filter ?? defaultFilter;

		// Async config
		this.#debounceMs = opts.debounceMs ?? 200;
		this.#minSearchLength = opts.minSearchLength ?? 0;
		this.#maxRetries = opts.maxRetries ?? 0;
		this.#retryDelay = opts.retryDelay ?? 1000;
		this.#retryBackoff = opts.retryBackoff ?? 'linear';
		this.#fallbackOptions = opts.fallbackOptions;
		this.#cacheResults = opts.cacheResults ?? false;
		this.#maxCacheSize = opts.maxCacheSize ?? Infinity;
		this.#staleWhileRevalidate = (opts.staleWhileRevalidate ?? false) && this.#cacheResults;
		this.#loadingMinDuration = opts.loadingMinDuration ?? 0;

		if (this.#cacheResults) {
			this.#cache = new Map();
		}

		if (typeof opts.options !== 'function') {
			// Static array — synchronous, always sync
			this.#asyncOptionsDetected = false;
			const staticOptions = opts.options as T[];
			this.filteredOptions = [...staticOptions];
			this.#initCursorAndSelection(staticOptions, opts.initialValue);
		} else {
			// Function options: mode detected on first userInput event.
			// #asyncOptionsDetected stays undefined until then.
			// Set #asyncOptionsDetected = undefined to indicate "pending probe".
			this.#asyncOptionsDetected = undefined;
		}

		this.on('key', (char, key) => this.#onKey(char, key));
		this.on('userInput', (value) => this.#onUserInputChanged(value));
		this.on('finalize', () => this.#onFinalize());
	}

	#initCursorAndSelection(options: T[], initialValue: unknown): void {
		let initialValues: unknown[] | undefined;
		if (initialValue && Array.isArray(initialValue)) {
			if (this.multiple) {
				initialValues = initialValue;
			} else {
				initialValues = initialValue.slice(0, 1);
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

	#onFinalize(): void {
		this.#cancelAllAsync();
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

	// ─────────────────────────────────────────────────────────────────
	// User input routing
	// ─────────────────────────────────────────────────────────────────

	#onUserInputChanged(value: string): void {
		if (value === this.#lastUserInput) {
			return;
		}
		this.#lastUserInput = value;

		// Confirmed async mode
		if (this.#asyncOptionsDetected === true) {
			this.#handleAsyncInputChange(value);
			return;
		}

		// Confirmed sync mode (static array or sync function)
		if (this.#asyncOptionsDetected === false) {
			this.#applySyncOptions(value);
			return;
		}

		// Mode unknown (function not yet probed)
		// Apply minSearchLength BEFORE probing to avoid unnecessary calls
		if (value.length > 0 && this.#minSearchLength > 0 && value.length < this.#minSearchLength) {
			this.searchTooShort = true;
			this.filteredOptions = [];
			this.focusedValue = undefined;
			if (!this.multiple) this.deselectAll();
			if (this.state !== 'initial') this.render();
			return;
		}

		// Probe the function to detect sync vs async.
		// Per the spec: "The detection call must also serve as the first fetch
		// (its result must not be discarded)."
		// Valid search: clear searchTooShort and probe
		this.searchTooShort = false;
		this.#probeOptions(value);
	}

	// ─────────────────────────────────────────────────────────────────
	// Sync path
	// ─────────────────────────────────────────────────────────────────

	#applySyncOptions(search: string): void {
		const options =
			typeof this.#options === 'function'
				? (this.#options as (this: AutocompletePrompt<T>) => T[]).call(this)
				: (this.#options as T[]);

		let filtered: T[];
		if (search) {
			filtered = options.filter((opt) => this.#filterFn(search, opt));
		} else {
			filtered = [...options];
		}
		this.filteredOptions = filtered;

		const valueCursor = getCursorForValue(this.focusedValue, filtered);
		this.#cursor = findCursor(valueCursor, 0, filtered);
		const focusedOption = filtered[this.#cursor];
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

	// ─────────────────────────────────────────────────────────────────
	// Detection probe (first input with function options)
	// ─────────────────────────────────────────────────────────────────

	#probeOptions(search: string): void {
		const ctrl = new AbortController();
		const fn = this.#options as AsyncOptionsFunction<T>;
		let result: T[] | Promise<T[]>;
		try {
			result = fn.call(this as unknown as never, search, { signal: ctrl.signal });
		} catch {
			// Sync throw → sync mode, empty result
			this.#asyncOptionsDetected = false;
			ctrl.abort();
			this.filteredOptions = [];
			return;
		}

		if (isThenable(result)) {
			// Async mode detected — this call serves as the first fetch
			this.#asyncOptionsDetected = true;
			this.#fetchSeq = 1;
			const seq = 1;
			this.#currentController = ctrl;
			this.loading = true;
			this.loadError = undefined;
			this.retryCount = 0;
			this.#fetchStartTime = Date.now();
			// Await without calling render yet (state may still be 'initial')
			this.#awaitFetchResult(search, seq, ctrl, result as Promise<T[]>);
		} else {
			// Sync mode detected — use result immediately
			this.#asyncOptionsDetected = false;
			ctrl.abort();
			this.#applySyncResultForSearch(search, result as T[]);
		}
	}

	#applySyncResultForSearch(search: string, options: T[]): void {
		let filtered: T[];
		if (search) {
			filtered = options.filter((opt) => this.#filterFn(search, opt));
		} else {
			filtered = [...options];
		}
		this.filteredOptions = filtered;

		const valueCursor = getCursorForValue(this.focusedValue, filtered);
		this.#cursor = findCursor(valueCursor, 0, filtered);
		const focusedOption = filtered[this.#cursor];
		if (focusedOption && !focusedOption.disabled) {
			this.focusedValue = focusedOption.value;
		} else {
			this.focusedValue = undefined;
		}
		if (!this.multiple) {
			if (this.focusedValue !== undefined) {
				this.selectedValues = [this.focusedValue];
			} else {
				this.deselectAll();
			}
		}
	}

	// ─────────────────────────────────────────────────────────────────
	// Async path
	// ─────────────────────────────────────────────────────────────────

	#handleAsyncInputChange(search: string): void {
		// Empty input always fetches (regardless of minSearchLength)
		if (search.length > 0 && this.#minSearchLength > 0 && search.length < this.#minSearchLength) {
			this.#enterSearchTooShort();
			return;
		}

		// Clear searchTooShort
		this.searchTooShort = false;

		// Check cache
		if (this.#cacheResults && this.#cache) {
			const cached = this.#cache.get(search);
			if (cached !== undefined) {
				if (this.#staleWhileRevalidate) {
					// Serve cached immediately, then revalidate in background
					this.#applyAsyncResults(search, cached);
					this.#startFetch(search);
				} else {
					// Non-SWR cache hit: serve, abort in-flight, invalidate pending
					this.#abortCurrentFetch();
					this.#fetchSeq++; // Invalidate any in-flight
					clearTimeout(this.#debounceTimer);
					this.#debounceTimer = undefined;
					this.loading = false;
					this.#applyAsyncResults(search, cached);
					if (this.state !== 'initial') this.render();
				}
				return;
			}
		}

		// Debounce the fetch
		clearTimeout(this.#debounceTimer);
		this.#debounceTimer = setTimeout(() => {
			this.#debounceTimer = undefined;
			this.#startFetch(search);
		}, this.#debounceMs);
	}

	#enterSearchTooShort(): void {
		this.#abortCurrentFetch();
		this.#fetchSeq++; // Invalidate any in-flight
		clearTimeout(this.#debounceTimer);
		this.#debounceTimer = undefined;
		this.searchTooShort = true;
		this.loading = false;
		this.filteredOptions = [];
		this.focusedValue = undefined;
		if (!this.multiple) {
			this.deselectAll();
		}
		if (this.state !== 'initial') this.render();
	}

	#abortCurrentFetch(): void {
		if (this.#currentController) {
			this.#currentController.abort();
			this.#currentController = undefined;
		}
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		clearTimeout(this.#minDurationTimer);
		this.#minDurationTimer = undefined;
		this.#pendingApply = undefined;
	}

	#startFetch(search: string): void {
		this.#abortCurrentFetch();
		this.#fetchSeq++;
		const seq = this.#fetchSeq;
		const controller = new AbortController();
		this.#currentController = controller;
		this.loading = true;
		this.loadError = undefined;
		this.retryCount = 0;
		this.#fetchStartTime = Date.now();
		if (this.state !== 'initial') this.render();

		const fn = this.#options as AsyncOptionsFunction<T>;
		let resultOrPromise: T[] | Promise<T[]>;
		try {
			resultOrPromise = fn.call(this as unknown as never, search, {
				signal: controller.signal,
			});
		} catch (err) {
			this.#handleFetchError(search, seq, controller, err);
			return;
		}

		if (isThenable(resultOrPromise)) {
			this.#awaitFetchResult(search, seq, controller, resultOrPromise as Promise<T[]>);
		} else {
			this.#onFetchSuccess(search, seq, resultOrPromise as T[]);
		}
	}

	#awaitFetchResult(
		search: string,
		seq: number,
		controller: AbortController,
		promise: Promise<T[]>
	): void {
		promise.then(
			(options) => {
				if (seq !== this.#fetchSeq) {
					return; // Stale
				}
				this.#onFetchSuccess(search, seq, options);
			},
			(err: unknown) => {
				if (seq !== this.#fetchSeq) {
					return; // Stale
				}
				this.#handleFetchError(search, seq, controller, err);
			}
		);
	}

	#onFetchSuccess(search: string, seq: number, rawOptions: T[]): void {
		// Update cache
		if (this.#cacheResults && this.#cache) {
			this.#setCacheEntry(search, rawOptions);
		}

		const applyResult = () => {
			if (seq !== this.#fetchSeq) {
				return; // Stale
			}
			this.loading = false;
			this.loadError = undefined;
			this.#applyAsyncResults(search, rawOptions);
			this.#currentController = undefined;
			if (this.state !== 'initial') this.render();
		};

		// Handle loadingMinDuration
		if (this.#loadingMinDuration > 0) {
			const elapsed = Date.now() - this.#fetchStartTime;
			const remaining = this.#loadingMinDuration - elapsed;
			if (remaining > 0) {
				this.#pendingApply = applyResult;
				this.#minDurationTimer = setTimeout(() => {
					this.#minDurationTimer = undefined;
					this.#pendingApply = undefined;
					applyResult();
				}, remaining);
				return;
			}
		}

		applyResult();
	}

	#handleFetchError(
		search: string,
		seq: number,
		controller: AbortController,
		err: unknown
	): void {
		if (seq !== this.#fetchSeq) {
			return; // Stale
		}

		// AbortError: silently set loading=false, do NOT set loadError
		if (err instanceof Error && err.name === 'AbortError') {
			this.loading = false;
			if (this.state !== 'initial') this.render();
			return;
		}

		// Retry if within budget
		if (this.retryCount < this.#maxRetries) {
			this.retryCount++;
			const delay =
				this.#retryBackoff === 'exponential'
					? this.#retryDelay * Math.pow(2, this.retryCount - 1)
					: this.#retryDelay;

			this.#retryTimer = setTimeout(() => {
				this.#retryTimer = undefined;
				if (seq !== this.#fetchSeq) {
					return; // Superseded by newer search
				}
				if (controller.signal.aborted) {
					return; // Was explicitly aborted (new search started)
				}
				const retryController = new AbortController();
				this.#currentController = retryController;
				this.#fetchStartTime = Date.now();
				const fn = this.#options as AsyncOptionsFunction<T>;
				let resultOrPromise: T[] | Promise<T[]>;
				try {
					resultOrPromise = fn.call(this as unknown as never, search, {
						signal: retryController.signal,
					});
				} catch (retryErr) {
					this.#handleFetchError(search, seq, retryController, retryErr);
					return;
				}
				if (isThenable(resultOrPromise)) {
					this.#awaitFetchResult(search, seq, retryController, resultOrPromise as Promise<T[]>);
				} else {
					this.#onFetchSuccess(search, seq, resultOrPromise as T[]);
				}
			}, delay);
			// Keep loading during retry
			if (this.state !== 'initial') this.render();
		} else {
			// All retries exhausted
			this.loading = false;
			this.loadError = err instanceof Error ? err.message : String(err);
			if (this.#fallbackOptions) {
				this.#applyAsyncResults(search, this.#fallbackOptions);
			} else {
				this.filteredOptions = [];
				this.focusedValue = undefined;
				if (!this.multiple) {
					this.deselectAll();
				}
			}
			this.#currentController = undefined;
			if (this.state !== 'initial') this.render();
		}
	}

	#applyAsyncResults(search: string, rawOptions: T[]): void {
		let filtered: T[];
		if (search) {
			filtered = rawOptions.filter((opt) => this.#filterFn(search, opt));
		} else {
			filtered = [...rawOptions];
		}
		this.filteredOptions = filtered;

		const valueCursor = getCursorForValue(this.focusedValue, filtered);
		this.#cursor = findCursor(valueCursor, 0, filtered);
		const focusedOption = filtered[this.#cursor];
		if (focusedOption && !focusedOption.disabled) {
			this.focusedValue = focusedOption.value;
		} else {
			this.focusedValue = undefined;
		}
		if (!this.multiple) {
			if (this.focusedValue !== undefined) {
				this.selectedValues = [this.focusedValue];
			} else {
				this.deselectAll();
			}
		}
	}

	#setCacheEntry(key: string, value: T[]): void {
		if (!this.#cache) return;
		if (this.#maxCacheSize !== Infinity && this.#cache.size >= this.#maxCacheSize) {
			const firstKey = this.#cache.keys().next().value;
			if (firstKey !== undefined) {
				this.#cache.delete(firstKey);
			}
		}
		this.#cache.set(key, value);
	}

	#cancelAllAsync(): void {
		this.#abortCurrentFetch();
		clearTimeout(this.#debounceTimer);
		this.#debounceTimer = undefined;
		// Reset transient async state
		this.loading = false;
		this.loadError = undefined;
		this.searchTooShort = false;
		this.retryCount = 0;
	}
}
