import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { autocomplete, autocompleteMultiselect } from '../src/autocomplete.js';

import { MockReadable, MockWritable } from './test-utils.js';

describe('autocomplete with async options', () => {
	let input: MockReadable;
	let output: MockWritable;

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test('async options function fetches and shows results', async () => {
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		const resultPromise = autocomplete({
			message: 'Search fruits',
			options: async (_search: string) => fetchPromise,
			debounceMs: 0,
			input,
			output,
		});

		// Advance debounce timer, then resolve fetch
		await vi.advanceTimersByTimeAsync(0);

		resolveFetch!([
			{ value: 'apple', label: 'Apple' },
			{ value: 'apricot', label: 'Apricot' },
		]);
		await fetchPromise;
		await Promise.resolve();

		// Submit first result
		input.emit('keypress', '', { name: 'return' });
		const value = await resultPromise;
		expect(value).toBe('apple');
	});

	test('shows loading message while fetching', async () => {
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		const resultPromise = autocomplete({
			message: 'Search',
			options: async () => fetchPromise,
			debounceMs: 0,
			loadingMessage: 'Searching...',
			input,
			output,
		});

		// Fire debounce for empty input
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();

		// Output should contain loading message
		const bufferContent = output.buffer.join('');
		expect(bufferContent).toContain('Searching...');

		resolveFetch!([]);
		await fetchPromise;
		input.emit('keypress', '', { name: 'return' });
		await resultPromise;
	});

	test('shows searchTooShort message', async () => {
		const resultPromise = autocomplete({
			message: 'Search',
			options: async (_search: string) => [],
			debounceMs: 0,
			minSearchLength: 3,
			input,
			output,
		});

		// Type 2 chars — too short
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		await Promise.resolve();

		const bufferContent = output.buffer.join('');
		expect(bufferContent).toContain('Type at least 3 characters to search');

		input.emit('keypress', '', { name: 'return' });
		await resultPromise;
	});

	test('shows custom noResultsMessage', async () => {
		const resultPromise = autocomplete({
			message: 'Search fruits',
			options: async (_search: string) => [],
			debounceMs: 0,
			noResultsMessage: 'Nothing found!',
			input,
			output,
		});

		// Trigger empty fetch and complete it
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
		await Promise.resolve();

		// Type something with no results
		input.emit('keypress', 'z', { name: 'z' });
		await vi.runAllTimersAsync();
		await Promise.resolve();

		const bufferContent = output.buffer.join('');
		expect(bufferContent).toContain('Nothing found!');

		input.emit('keypress', '', { name: 'return' });
		await resultPromise;
	});

	test('async options in autocompleteMultiselect', async () => {
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		const resultPromise = autocompleteMultiselect({
			message: 'Select fruits',
			options: async (_search: string) => fetchPromise,
			debounceMs: 0,
			input,
			output,
		});

		resolveFetch!([
			{ value: 'apple', label: 'Apple' },
			{ value: 'banana', label: 'Banana' },
		]);
		await fetchPromise;
		await Promise.resolve();

		// Navigate and select
		input.emit('keypress', '', { name: 'down' });
		input.emit('keypress', '', { name: 'tab' });
		input.emit('keypress', '', { name: 'return' });
		const value = await resultPromise;
		expect(Array.isArray(value)).toBe(true);
	});

	test('passes debounceMs through to core prompt', async () => {
		let fetchCount = 0;
		const resultPromise = autocomplete({
			message: 'Search',
			options: async (_search: string) => {
				fetchCount++;
				return [];
			},
			debounceMs: 200,
			input,
			output,
		});

		// Emit rapid inputs
		input.emit('keypress', 'a', { name: 'a' });
		input.emit('keypress', 'p', { name: 'p' });
		input.emit('keypress', 'p', { name: 'p' });

		// Not past debounce
		await vi.advanceTimersByTimeAsync(100);
		expect(fetchCount).toBe(0);

		// Past debounce
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();

		// Only one fetch should have fired
		expect(fetchCount).toBeGreaterThanOrEqual(1);
		expect(fetchCount).toBeLessThanOrEqual(2);

		input.emit('keypress', '', { name: 'return' });
		await resultPromise;
	});
});

