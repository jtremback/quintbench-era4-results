import { styleText } from 'node:util';
import { AutocompletePrompt, type AsyncOptionsFn, settings } from '@clack/core';
import {
	type CommonOptions,
	S_BAR,
	S_BAR_END,
	S_CHECKBOX_INACTIVE,
	S_CHECKBOX_SELECTED,
	S_RADIO_ACTIVE,
	S_RADIO_INACTIVE,
	symbol,
} from './common.js';
import { limitOptions } from './limit-options.js';
import type { Option } from './select.js';

function getLabel<T>(option: Option<T>) {
	return option.label ?? String(option.value ?? '');
}

function getFilteredOption<T>(searchText: string, option: Option<T>): boolean {
	if (!searchText) {
		return true;
	}
	const label = (option.label ?? String(option.value ?? '')).toLowerCase();
	const hint = (option.hint ?? '').toLowerCase();
	const value = String(option.value).toLowerCase();
	const term = searchText.toLowerCase();

	return label.includes(term) || hint.includes(term) || value.includes(term);
}

/** Shared async options passed through to the core AutocompletePrompt. */
interface AsyncSharedOptions<Value> {
	/** Debounce delay in ms. Defaults to 200. */
	debounceMs?: number;
	/** Cache fetched results per search string. */
	cacheResults?: boolean;
	/** Max number of cache entries. Defaults to 50. */
	maxCacheSize?: number;
	/**
	 * Minimum input length to trigger a fetch.
	 * Empty input always fetches.
	 */
	minSearchLength?: number;
	/** Max retry attempts on fetch error. Defaults to 0. */
	maxRetries?: number;
	/** Delay between retries in ms. Defaults to 1000. */
	retryDelay?: number;
	/** Backoff strategy for retries. */
	retryBackoff?: 'linear' | 'exponential';
	/**
	 * Serve cached results while revalidating in the background.
	 * Requires cacheResults to be true.
	 */
	staleWhileRevalidate?: boolean;
	/** Options shown when all retries are exhausted. */
	fallbackOptions?: Option<Value>[];
	/**
	 * Keep loading true for at least this many ms.
	 * Useful to prevent flash of content on fast connections.
	 */
	loadingMinDuration?: number;
	/** Message shown while fetching. Defaults to "Loading…". */
	loadingMessage?: string;
	/** Message shown when the search returns no results. Defaults to "No matches found". */
	noResultsMessage?: string;
}

interface AutocompleteSharedOptions<Value> extends CommonOptions, AsyncSharedOptions<Value> {
	/**
	 * The message to display to the user.
	 */
	message: string;
	/**
	 * Available options for the autocomplete prompt.
	 * Accepts a static array, a synchronous function, or an async resolver.
	 */
	options:
		| Option<Value>[]
		| ((this: AutocompletePrompt<Option<Value>>) => Option<Value>[])
		| AsyncOptionsFn<Option<Value>>;
	/**
	 * Maximum number of items to display at once.
	 */
	maxItems?: number;
	/**
	 * Placeholder text to display when no input is provided.
	 */
	placeholder?: string;
	/**
	 * Validates the value
	 */
	validate?: (value: Value | Value[] | undefined) => string | Error | undefined;
	/**
	 * Custom filter function to match options against search input.
	 * If not provided, a default filter that matches label, hint, and value is used.
	 */
	filter?: (search: string, option: Option<Value>) => boolean;
}

export interface AutocompleteOptions<Value> extends AutocompleteSharedOptions<Value> {
	/**
	 * The initial selected value.
	 */
	initialValue?: Value;
	/**
	 * The initial user input
	 */
	initialUserInput?: string;
}

export const autocomplete = <Value>(opts: AutocompleteOptions<Value>) => {
	const prompt = new AutocompletePrompt({
		options: opts.options,
		initialValue: opts.initialValue ? [opts.initialValue] : undefined,
		initialUserInput: opts.initialUserInput,
		placeholder: opts.placeholder,
		filter:
			opts.filter ??
			((search: string, opt: Option<Value>) => {
				return getFilteredOption(search, opt);
			}),
		signal: opts.signal,
		input: opts.input,
		output: opts.output,
		validate: opts.validate,
		// Async options
		debounceMs: opts.debounceMs,
		cacheResults: opts.cacheResults,
		maxCacheSize: opts.maxCacheSize,
		minSearchLength: opts.minSearchLength,
		maxRetries: opts.maxRetries,
		retryDelay: opts.retryDelay,
		retryBackoff: opts.retryBackoff,
		staleWhileRevalidate: opts.staleWhileRevalidate,
		fallbackOptions: opts.fallbackOptions,
		loadingMinDuration: opts.loadingMinDuration,
		render() {
			const hasGuide = opts.withGuide ?? settings.withGuide;
			// Title and message display
			const headings = hasGuide
				? [`${styleText('gray', S_BAR)}`, `${symbol(this.state)}  ${opts.message}`]
				: [`${symbol(this.state)}  ${opts.message}`];
			const userInput = this.userInput;
			const options = this.options;
			const placeholder = opts.placeholder;
			const showPlaceholder = userInput === '' && placeholder !== undefined;
			const opt = (option: Option<Value>, state: 'inactive' | 'active' | 'disabled') => {
				const label = getLabel(option);
				const hint =
					option.hint && option.value === this.focusedValue
						? styleText('dim', ` (${option.hint})`)
						: '';
				switch (state) {
					case 'active':
						return `${styleText('green', S_RADIO_ACTIVE)} ${label}${hint}`;
					case 'inactive':
						return `${styleText('dim', S_RADIO_INACTIVE)} ${styleText('dim', label)}`;
					case 'disabled':
						return `${styleText('gray', S_RADIO_INACTIVE)} ${styleText(['strikethrough', 'gray'], label)}`;
				}
			};

			// Handle different states
			switch (this.state) {
				case 'submit': {
					// Show selected value — check filteredOptions then historical lookup
					const selectedOpts: Option<Value>[] = [];
					for (const v of this.selectedValues) {
						const found = this.getOptionByValue(v as Option<Value>['value']);
						if (found) selectedOpts.push(found as Option<Value>);
					}
					const label =
						selectedOpts.length > 0
							? `  ${styleText('dim', selectedOpts.map(getLabel).join(', '))}`
							: '';
					const submitPrefix = hasGuide ? styleText('gray', S_BAR) : '';
					return `${headings.join('\n')}\n${submitPrefix}${label}`;
				}

				case 'cancel': {
					const userInputText = userInput
						? `  ${styleText(['strikethrough', 'dim'], userInput)}`
						: '';
					const cancelPrefix = hasGuide ? styleText('gray', S_BAR) : '';
					return `${headings.join('\n')}\n${cancelPrefix}${userInputText}`;
				}

				default: {
					const barStyle = this.state === 'error' ? 'yellow' : 'cyan';
					const guidePrefix = hasGuide ? `${styleText(barStyle, S_BAR)}  ` : '';
					const guidePrefixEnd = hasGuide ? styleText(barStyle, S_BAR_END) : '';
					// Display cursor position - show plain text in navigation mode
					let searchText = '';
					if (this.isNavigating || showPlaceholder) {
						const searchTextValue = showPlaceholder ? placeholder : userInput;
						searchText = searchTextValue !== '' ? ` ${styleText('dim', searchTextValue)}` : '';
					} else {
						searchText = ` ${this.userInputWithCursor}`;
					}

					// Show match count if filtered (only for non-async modes)
					const matches =
						!this.loading &&
						!this.searchTooShort &&
						this.filteredOptions.length !== options.length
							? styleText(
									'dim',
									` (${this.filteredOptions.length} match${this.filteredOptions.length === 1 ? '' : 'es'})`
								)
							: '';

					// Status lines
					const statusLines: string[] = [];

					if (this.loading) {
						const loadingMsg = opts.loadingMessage ?? 'Loading…';
						const retryInfo =
							this.retryCount > 0
								? styleText('dim', ` (attempt ${this.retryCount + 1})`)
								: '';
						statusLines.push(
							`${guidePrefix}${styleText('dim', loadingMsg)}${retryInfo}`
						);
					} else if (this.searchTooShort) {
						const n = opts.minSearchLength ?? 0;
						statusLines.push(
							`${guidePrefix}${styleText('dim', `Type at least ${n} character${n === 1 ? '' : 's'}`)}`
						);
					} else if (this.loadError) {
						statusLines.push(
							`${guidePrefix}${styleText('yellow', this.loadError)}`
						);
					} else if (this.filteredOptions.length === 0 && userInput) {
						const noResultsMsg = opts.noResultsMessage ?? 'No matches found';
						statusLines.push(
							`${guidePrefix}${styleText('yellow', noResultsMsg)}`
						);
					}

					const validationError =
						this.state === 'error'
							? [`${guidePrefix}${styleText('yellow', this.error)}`]
							: [];

					if (hasGuide) {
						headings.push(`${guidePrefix.trimEnd()}`);
					}
					headings.push(
						`${guidePrefix}${styleText('dim', 'Search:')}${searchText}${matches}`,
						...statusLines,
						...validationError
					);

					// Show instructions
					const instructions = [
						`${styleText('dim', '↑/↓')} to select`,
						`${styleText('dim', 'Enter:')} confirm`,
						`${styleText('dim', 'Type:')} to search`,
					];

					const footers = [`${guidePrefix}${instructions.join(' • ')}`, guidePrefixEnd];

					// Render options with selection (hide when loading/error/tooShort)
					const shouldShowOptions =
						!this.loading && !this.searchTooShort && !this.loadError;
					const displayOptions =
						shouldShowOptions && this.filteredOptions.length > 0
							? limitOptions({
									cursor: this.cursor,
									options: this.filteredOptions,
									columnPadding: hasGuide ? 3 : 0,
									rowPadding: headings.length + footers.length,
									style: (option, active) => {
										return opt(
											option,
											option.disabled ? 'disabled' : active ? 'active' : 'inactive'
										);
									},
									maxItems: opts.maxItems,
									output: opts.output,
								})
							: [];

					// Return the formatted prompt
					return [
						...headings,
						...displayOptions.map((option) => `${guidePrefix}${option}`),
						...footers,
					].join('\n');
				}
			}
		},
	});

	// Return the result or cancel symbol
	return prompt.prompt() as Promise<Value | symbol>;
};

// Type definition for the autocompleteMultiselect component
export interface AutocompleteMultiSelectOptions<Value> extends AutocompleteSharedOptions<Value> {
	/**
	 * The initial selected values
	 */
	initialValues?: Value[];
	/**
	 * If true, at least one option must be selected
	 */
	required?: boolean;
}

/**
 * Integrated autocomplete multiselect - combines type-ahead filtering with multiselect in one UI
 */
export const autocompleteMultiselect = <Value>(opts: AutocompleteMultiSelectOptions<Value>) => {
	const formatOption = (
		option: Option<Value>,
		active: boolean,
		selectedValues: Value[],
		focusedValue: Value | undefined
	) => {
		const isSelected = selectedValues.includes(option.value);
		const label = option.label ?? String(option.value ?? '');
		const hint =
			option.hint && focusedValue !== undefined && option.value === focusedValue
				? styleText('dim', ` (${option.hint})`)
				: '';
		const checkbox = isSelected
			? styleText('green', S_CHECKBOX_SELECTED)
			: styleText('dim', S_CHECKBOX_INACTIVE);

		if (option.disabled) {
			return `${styleText('gray', S_CHECKBOX_INACTIVE)} ${styleText(['strikethrough', 'gray'], label)}`;
		}
		if (active) {
			return `${checkbox} ${label}${hint}`;
		}
		return `${checkbox} ${styleText('dim', label)}`;
	};

	// Create text prompt which we'll use as foundation
	const prompt = new AutocompletePrompt<Option<Value>>({
		options: opts.options,
		multiple: true,
		placeholder: opts.placeholder,
		filter:
			opts.filter ??
			((search, opt) => {
				return getFilteredOption(search, opt);
			}),
		validate: () => {
			if (opts.required && prompt.selectedValues.length === 0) {
				return 'Please select at least one item';
			}
			return undefined;
		},
		initialValue: opts.initialValues,
		signal: opts.signal,
		input: opts.input,
		output: opts.output,
		// Async options
		debounceMs: opts.debounceMs,
		cacheResults: opts.cacheResults,
		maxCacheSize: opts.maxCacheSize,
		minSearchLength: opts.minSearchLength,
		maxRetries: opts.maxRetries,
		retryDelay: opts.retryDelay,
		retryBackoff: opts.retryBackoff,
		staleWhileRevalidate: opts.staleWhileRevalidate,
		fallbackOptions: opts.fallbackOptions,
		loadingMinDuration: opts.loadingMinDuration,
		render() {
			// Title and symbol
			const title = `${styleText('gray', S_BAR)}\n${symbol(this.state)}  ${opts.message}\n`;

			// Selection counter
			const userInput = this.userInput;
			const placeholder = opts.placeholder;
			const showPlaceholder = userInput === '' && placeholder !== undefined;

			// Search input display
			const searchText =
				this.isNavigating || showPlaceholder
					? styleText('dim', showPlaceholder ? placeholder : userInput)
					: this.userInputWithCursor;

			const options = this.options;

			const matches =
				!this.loading &&
				!this.searchTooShort &&
				this.filteredOptions.length !== options.length
					? styleText(
							'dim',
							` (${this.filteredOptions.length} match${this.filteredOptions.length === 1 ? '' : 'es'})`
						)
					: '';

			// Render prompt state
			switch (this.state) {
				case 'submit': {
					return `${title}${styleText('gray', S_BAR)}  ${styleText('dim', `${this.selectedValues.length} items selected`)}`;
				}
				case 'cancel': {
					return `${title}${styleText('gray', S_BAR)}  ${styleText(['strikethrough', 'dim'], userInput)}`;
				}
				default: {
					const barStyle = this.state === 'error' ? 'yellow' : 'cyan';
					// Instructions
					const instructions = [
						`${styleText('dim', '↑/↓')} to navigate`,
						`${styleText('dim', this.isNavigating ? 'Space/Tab:' : 'Tab:')} select`,
						`${styleText('dim', 'Enter:')} confirm`,
						`${styleText('dim', 'Type:')} to search`,
					];

					// Status messages
					const statusLines: string[] = [];
					if (this.loading) {
						const loadingMsg = opts.loadingMessage ?? 'Loading…';
						const retryInfo =
							this.retryCount > 0
								? styleText('dim', ` (attempt ${this.retryCount + 1})`)
								: '';
						statusLines.push(
							`${styleText(barStyle, S_BAR)}  ${styleText('dim', loadingMsg)}${retryInfo}`
						);
					} else if (this.searchTooShort) {
						const n = opts.minSearchLength ?? 0;
						statusLines.push(
							`${styleText(barStyle, S_BAR)}  ${styleText('dim', `Type at least ${n} character${n === 1 ? '' : 's'}`)}`
						);
					} else if (this.loadError) {
						statusLines.push(
							`${styleText(barStyle, S_BAR)}  ${styleText('yellow', this.loadError)}`
						);
					} else if (this.filteredOptions.length === 0 && userInput) {
						const noResultsMsg = opts.noResultsMessage ?? 'No matches found';
						statusLines.push(
							`${styleText(barStyle, S_BAR)}  ${styleText('yellow', noResultsMsg)}`
						);
					}

					const errorMessage =
						this.state === 'error'
							? [`${styleText(barStyle, S_BAR)}  ${styleText('yellow', this.error)}`]
							: [];

					// Calculate header and footer line counts for rowPadding
					const headerLines = [
						...`${title}${styleText(barStyle, S_BAR)}`.split('\n'),
						`${styleText(barStyle, S_BAR)}  ${styleText('dim', 'Search:')} ${searchText}${matches}`,
						...statusLines,
						...errorMessage,
					];
					const footerLines = [
						`${styleText(barStyle, S_BAR)}  ${instructions.join(' • ')}`,
						styleText(barStyle, S_BAR_END),
					];

					const shouldShowOptions =
						!this.loading && !this.searchTooShort && !this.loadError;

					// Get limited options for display
					const displayOptions =
						shouldShowOptions && this.filteredOptions.length > 0
							? limitOptions({
									cursor: this.cursor,
									options: this.filteredOptions,
									style: (option, active) =>
										formatOption(option, active, this.selectedValues, this.focusedValue),
									maxItems: opts.maxItems,
									output: opts.output,
									rowPadding: headerLines.length + footerLines.length,
								})
							: [];

					// Build the prompt display
					return [
						...headerLines,
						...displayOptions.map((option) => `${styleText(barStyle, S_BAR)}  ${option}`),
						...footerLines,
					].join('\n');
				}
			}
		},
	});

	// Return the result or cancel symbol
	return prompt.prompt() as Promise<Value[] | symbol>;
};
