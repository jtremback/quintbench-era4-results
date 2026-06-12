import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { autocomplete, autocompleteMultiselect } from '../src/autocomplete.js';
import { MockReadable, MockWritable } from './test-utils.js';

const FRUITS = [
	{ value: 'apple', label: 'Apple' },
	{ value: 'banana', label: 'Banana' },
];

describe('autocomplete (async wrapper)', () => {
	let input: MockReadable;
	let output: MockWritable;

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('accepts async options and shows loading message', async () => {
		let resolveFetch!: (v: typeof FRUITS) => void;
		const asyncFn = vi.fn(async () => new Promise<typeof FRUITS>((r) => { resolveFetch = r; }));

		const result = autocomplete({
			message: 'Pick',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			loadingMessage: 'Searching...',
		});

		await vi.runAllTimersAsync();

		// loading should be visible in the rendered output
		const outputText = output.buffer.join('');
		expect(outputText).toContain('Searching...');

		resolveFetch(FRUITS);
		await Promise.resolve();
		await Promise.resolve();

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('shows searchTooShort message when minSearchLength is set', async () => {
		const asyncFn = vi.fn(async () => FRUITS);
		const result = autocomplete({
			message: 'Pick',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			minSearchLength: 3,
		});

		await vi.runAllTimersAsync(); // initial empty fetch
		await Promise.resolve();

		// Reset output to check searchTooShort state
		output.buffer = [];
		// Simulate typing 1 char
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		const outputText = output.buffer.join('');
		expect(outputText).toContain('Type at least 3 characters');

		input.emit('keypress', '', { name: 'return' });
		await result.catch(() => {});
	});

	test('passes async options through to core prompt', async () => {
		const asyncFn = vi.fn(async (search: string) =>
			FRUITS.filter((f) => !search || f.label.toLowerCase().includes(search))
		);

		const result = autocomplete({
			message: 'Pick',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 50,
			cacheResults: true,
			maxRetries: 1,
			retryDelay: 100,
		});

		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		// asyncFn should have been called with empty search
		expect(asyncFn).toHaveBeenCalledWith('', expect.objectContaining({ signal: expect.any(AbortSignal) }));

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('shows noResultsMessage when no matches', async () => {
		const asyncFn = vi.fn(async () => []);
		const result = autocomplete({
			message: 'Pick',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			noResultsMessage: 'Nothing found',
		});

		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		// Type something to trigger noResults display
		output.buffer = [];
		input.emit('keypress', 'x', { name: 'x' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		const outputText = output.buffer.join('');
		expect(outputText).toContain('Nothing found');

		input.emit('keypress', '', { name: 'return' });
		await result.catch(() => {});
	});
});

describe('autocompleteMultiselect (async wrapper)', () => {
	let input: MockReadable;
	let output: MockWritable;

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('passes async options through correctly', async () => {
		const asyncFn = vi.fn(async () => FRUITS);

		const result = autocompleteMultiselect({
			message: 'Pick',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			minSearchLength: 2,
		});

		await vi.runAllTimersAsync(); // initial empty fetch
		await Promise.resolve();
		await Promise.resolve();

		expect(asyncFn).toHaveBeenCalledWith('', expect.objectContaining({ signal: expect.any(AbortSignal) }));

		// Type 1 char (below minSearchLength=2)
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		const outputText = output.buffer.join('');
		expect(outputText).toContain('Type at least 2 characters');

		input.emit('keypress', '', { name: 'return' });
		await result.catch(() => {});
	});
});
