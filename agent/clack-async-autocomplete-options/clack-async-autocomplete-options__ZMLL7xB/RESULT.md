# agent: clack-async-autocomplete-options

- **trial:** `clack-async-autocomplete-options__ZMLL7xB`
- **reward:** **0**  (1 = all hidden tests pass, 0 = fail/timeout)
- **model:** `bedrock/us.anthropic.claude-sonnet-4-6`   **reasoning_effort:** `high`
- **steps:** 106   **cost (litellm):** $6.22
- **tokens:** completion 95533, reasoning 13883, cached 10917421

## Hidden-test result (verifier)
```


 Test Files  1 failed (1)
      Tests  10 failed | 49 passed (59)
   Start at  19:32:52
   Duration  2.15s (transform 683ms, setup 0ms, collect 754ms, tests 221ms, environment 0ms, prepare 217ms)

/app/packages/core:
 ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @clack/core@1.1.0 test: `vitest run "test/prompts/async-autocomplete.test.ts"`
Exit status 1

> @clack/prompts@1.1.0 test /app/packages/prompts
> vitest run "test/async-autocomplete.test.ts"


 RUN  v3.2.4 /app/packages/prompts

 ✓ test/async-autocomplete.test.ts (25 tests) 184ms

 Test Files  1 passed (1)
      Tests  25 passed (25)
   Start at  19:32:59
   Duration  2.06s (transform 667ms, setup 0ms, collect 817ms, tests 184ms, environment 0ms, prepare 182ms)

[verifier] New tests exit code: 1
```
