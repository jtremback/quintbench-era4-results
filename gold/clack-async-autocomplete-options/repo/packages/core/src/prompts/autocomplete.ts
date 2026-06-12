import type { Key } from 'node:readline';
import { styleText } from 'node:util';
import { findCursor } from '../utils/cursor.js';
import {
	abortAndClear,
	clearTimer,
	computeRetryDelay,
	DEFAULT_DEBOUNCE_MS,
	DEFAULT_LOADING_MIN_DURATION,
	DEFAULT_MAX_CACHE_SIZE,
	DEFAULT_RETRY_DELAY,
	isAbortError,
	isThenable,
	shouldEnforceMinSearchLength,
	toLoadError,
	type AsyncResolver,
	type RetryBackoff,
	withBoundedCacheSet,
} from './autocomplete-async.js';
import Prompt, { type PromptOptions } from './prompt.js';

interface OptionLike {
	value: unknown;
	label?: string;
	disabled?: boolean;
}

type FilterFunction<T extends OptionLike> = (search: string, opt: T) => boolean;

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
		| ((search: string, opts: { signal: AbortSignal }) => Promise<T[]>);
	filter?: FilterFunction<T>;
	multiple?: boolean;
	placeholder?: string;
	debounceMs?: number;
	cacheResults?: boolean;
	maxCacheSize?: number;
	minSearchLength?: number;
	maxRetries?: number;
	retryDelay?: number;
	retryBackoff?: RetryBackoff;
	staleWhileRevalidate?: boolean;
	fallbackOptions?: T[];
	loadingMinDuration?: number;
}

export default class AutocompletePrompt<T extends OptionLike> extends Prompt<
	T['value'] | T['value'][]
> {
	filteredOptions: T[];
	multiple: boolean;
	isNavigating = false;
	selectedValues: Array<T['value']> = [];
	loading = false;
	loadError: string | undefined;
	searchTooShort = false;
	retryCount = 0;

	focusedValue: T['value'] | undefined;
	#cursor = 0;
	#lastUserInput = '';
	#filterFn: FilterFunction<T>;
	#options: T[] | (() => T[]);
	#placeholder: string | undefined;
	#isAsync = false;
	#asyncFetcher: AsyncResolver<T> | undefined;
	#debounceMs = DEFAULT_DEBOUNCE_MS;
	#debounceTimer: ReturnType<typeof setTimeout> | undefined;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#fetchId = 0;
	#abortController: AbortController | undefined;
	#cache = new Map<string, T[]>();
	#cacheEnabled = false;
	#maxCacheSize = DEFAULT_MAX_CACHE_SIZE;
	#minSearchLength = 0;
	#maxRetries = 0;
	#retryDelay = DEFAULT_RETRY_DELAY;
	#retryBackoff: RetryBackoff = 'linear';
	#currentRetryCount = 0;
	#staleWhileRevalidate = false;
	#fallbackOptions: T[] | undefined;
	#loadingMinDuration = DEFAULT_LOADING_MIN_DURATION;
	#loadingStartedAt = 0;
	#loadingMinTimer: ReturnType<typeof setTimeout> | undefined;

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
		if (typeof this.#options === 'function') {
			return this.#options();
		}
		return this.#options;
	}

	constructor(opts: AutocompleteOptions<T>) {
		super(opts);

		this.#placeholder = opts.placeholder;
		this.multiple = opts.multiple === true;
		this.#filterFn = opts.filter ?? defaultFilter;
		this.#cacheEnabled = opts.cacheResults === true;
		this.#maxCacheSize = opts.maxCacheSize ?? DEFAULT_MAX_CACHE_SIZE;
		this.#minSearchLength = opts.minSearchLength ?? 0;
		this.#maxRetries = opts.maxRetries ?? 0;
		this.#retryDelay = opts.retryDelay ?? DEFAULT_RETRY_DELAY;
		this.#retryBackoff = opts.retryBackoff ?? 'linear';
		this.#staleWhileRevalidate = opts.staleWhileRevalidate === true;
		this.#fallbackOptions = opts.fallbackOptions;
		this.#loadingMinDuration = opts.loadingMinDuration ?? DEFAULT_LOADING_MIN_DURATION;

		if (typeof opts.options === 'function') {
			this.#abortController = new AbortController();
			const initialResult = (opts.options as Function).call(this, '', {
				signal: this.#abortController.signal,
			});
			if (isThenable<T[]>(initialResult)) {
				this.#isAsync = true;
				this.#asyncFetcher = opts.options as AsyncResolver<T>;
				this.#debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
				this.#options = [];
				this.filteredOptions = [];
				this.loading = true;
				this.#handleFetchResult(
					initialResult as Promise<T[]>,
					++this.#fetchId,
					true,
					''
				);
				this.focusedValue = undefined;
			} else {
				this.#abortController = abortAndClear(this.#abortController);
				this.#options = opts.options as (this: AutocompletePrompt<T>) => T[];
				this.filteredOptions = [...(initialResult as T[])];
				this.#initSelection(opts, initialResult as T[]);
			}
		} else {
			this.#options = opts.options;
			this.filteredOptions = [...opts.options];
			this.#initSelection(opts, opts.options);
		}

		this.on('key', (char, key) => this.#onKey(char, key));
		this.on('userInput', (value) => this.#onUserInputChanged(value));
		this.on('finalize', () => this.#cleanup());
	}

	/**
	 * Abort in-flight fetches and clear pending timers on prompt close.
	 */
	#cleanup(): void {
		this.#debounceTimer = clearTimer(this.#debounceTimer);
		this.#retryTimer = clearTimer(this.#retryTimer);
		this.#loadingMinTimer = clearTimer(this.#loadingMinTimer);
		this.#abortController = abortAndClear(this.#abortController);
		// Increment fetchId to invalidate any in-flight callbacks
		this.#fetchId++;
		// Reset transient async state
		this.loading = false;
		this.loadError = undefined;
		this.searchTooShort = false;
		this.retryCount = 0;
		this.#currentRetryCount = 0;
	}

	#initSelection(opts: AutocompleteOptions<T>, options: T[]): void {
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

	clearCache(): void {
		this.#cache.clear();
	}

	#onUserInputChanged(value: string): void {
		if (value !== this.#lastUserInput) {
			this.#lastUserInput = value;

			if (this.#isAsync) {
				if (shouldEnforceMinSearchLength(value, this.#minSearchLength)) {
					this.searchTooShort = true;
					this.loading = false;
					this.loadError = undefined;
					this.retryCount = 0;
					this.#currentRetryCount = 0;
					this.#debounceTimer = clearTimer(this.#debounceTimer);
					this.#retryTimer = clearTimer(this.#retryTimer);
					this.#abortController = abortAndClear(this.#abortController);
					this.#fetchId++;
					this.filteredOptions = [];
					this.#updateCursorAndFocus();
					if (this.state === 'active') {
						this.render();
					}
					return;
				}
				this.searchTooShort = false;
				this.#debounceFetch(value);
				return;
			}

			const options = this.options;

			if (value) {
				this.filteredOptions = options.filter((opt) => this.#filterFn(value, opt));
			} else {
				this.filteredOptions = [...options];
			}
			this.#updateCursorAndFocus();
		}
	}

	#updateCursorAndFocus(): void {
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

	#debounceFetch(search: string): void {
		this.#debounceTimer = clearTimer(this.#debounceTimer);
		// Cancel any pending retry from a previous failed fetch
		this.#retryTimer = clearTimer(this.#retryTimer);
		this.#debounceTimer = setTimeout(() => {
			this.#doFetch(search);
		}, this.#debounceMs);
	}

	#doFetch(search: string): void {
		if (this.#cacheEnabled) {
			const cached = this.#cache.get(search);
			if (cached !== undefined) {
				if (this.#staleWhileRevalidate) {
					// SWR: invalidate any in-flight fetch first, then show stale data.
					this.#fetchId++;
					this.#abortController = abortAndClear(this.#abortController);
					this.filteredOptions = cached;
					this.loading = true;
					this.loadError = undefined;
					this.retryCount = 0;
					this.#currentRetryCount = 0;
					this.#updateCursorAndFocus();
					if (this.state === 'active') {
						this.render();
					}
					// Do NOT return — fall through to start a background fetch.
				} else {
					// Standard cache: serve from cache, cancel older in-flight requests.
					this.#fetchId++;
					this.#abortController = abortAndClear(this.#abortController);
					this.loading = false;
					this.loadError = undefined;
					this.retryCount = 0;
					this.#currentRetryCount = 0;
					this.filteredOptions = cached;
					this.#updateCursorAndFocus();
					if (this.state === 'active') {
						this.render();
					}
					return;
				}
			}
		}

		this.#fetchId++;
		this.loading = true;
		this.loadError = undefined;
		this.#loadingStartedAt = Date.now();
		this.#loadingMinTimer = clearTimer(this.#loadingMinTimer);
		this.retryCount = 0;
		this.#currentRetryCount = 0;

		this.#abortController = abortAndClear(this.#abortController);
		this.#abortController = new AbortController();

		if (this.state === 'active') {
			this.render();
		}

		this.#executeFetch(search, this.#fetchId);
	}

	#executeFetch(search: string, fetchId: number): void {
		const promise = this.#asyncFetcher!(search, {
			signal: this.#abortController!.signal,
		});
		this.#handleFetchResult(promise, fetchId, false, search);
	}

	#handleFetchResult(
		promise: Promise<T[]>,
		fetchId: number,
		isInitial: boolean,
		search: string
	): void {
		promise.then(
			(results) => {
				if (fetchId !== this.#fetchId) return;

				const applyResults = () => {
					this.loading = false;
					this.loadError = undefined;
					this.retryCount = 0;
					this.#currentRetryCount = 0;
					if (isInitial) {
						this.#options = results;
					}
					if (this.#cacheEnabled) {
						withBoundedCacheSet(this.#cache, search, results, this.#maxCacheSize);
					}
					this.filteredOptions = results;
					this.#updateCursorAndFocus();
					if (this.state === 'active') {
						this.render();
					}
				};

				if (this.#loadingMinDuration > 0) {
					const elapsed = Date.now() - this.#loadingStartedAt;
					const remaining = this.#loadingMinDuration - elapsed;
					if (remaining > 0) {
						this.#loadingMinTimer = setTimeout(() => {
							this.#loadingMinTimer = undefined;
							if (fetchId !== this.#fetchId) return;
							applyResults();
						}, remaining);
						return;
					}
				}

				applyResults();
			},
			(err) => {
				if (fetchId !== this.#fetchId) return;
				if (isAbortError(err)) {
					this.loading = false;
					return;
				}
				if (this.#maxRetries > 0 && this.#currentRetryCount < this.#maxRetries) {
					this.#currentRetryCount++;
					this.retryCount = this.#currentRetryCount;
					if (this.state === 'active') {
						this.render();
					}
					const delay = computeRetryDelay(
						this.#retryDelay,
						this.#currentRetryCount,
						this.#retryBackoff
					);
					this.#retryTimer = setTimeout(() => {
						this.#retryTimer = undefined;
						if (fetchId !== this.#fetchId) return;
						this.#executeFetch(search, fetchId);
					}, delay);
					return;
				}
				this.loading = false;
				this.loadError = toLoadError(err);
				this.retryCount = 0;

				// Show fallback options when all retries are exhausted
				if (this.#fallbackOptions && this.#fallbackOptions.length > 0) {
					this.filteredOptions = this.#fallbackOptions;
					this.#updateCursorAndFocus();
				}

				if (this.state === 'active') {
					this.render();
				}
			}
		);
	}
}
