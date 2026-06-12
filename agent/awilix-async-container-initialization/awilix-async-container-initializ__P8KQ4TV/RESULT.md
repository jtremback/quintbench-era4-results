# agent: awilix-async-container-initialization

- **trial:** `awilix-async-container-initializ__P8KQ4TV`
- **reward:** **0**  (1 = all hidden tests pass, 0 = fail/timeout)
- **model:** `bedrock/us.anthropic.claude-sonnet-4-6`   **reasoning_effort:** `high`
- **steps:** 117   **cost (litellm):** $5.05
- **tokens:** completion 64850, reasoning 7420, cached 10209014

## Hidden-test result (verifier)
```

    - Expected  - 0
    + Received  + 1

      Array [
    +   "parentSingleton",
        "scoped",
      ]

      370 |
      371 |       await scope.initialize()
    > 372 |       expect(initOrder).toEqual(['scoped'])
          |                         ^
      373 |
      374 |       await container.initialize()
      375 |       expect(initOrder).toEqual(['scoped', 'parentSingleton'])

      at Object.<anonymous> (src/__tests__/async-initialization.test.ts:372:25)

Test Suites: 1 failed, 1 total
Tests:       2 failed, 22 passed, 24 total
Snapshots:   0 total
Time:        3.07 s
Ran all test suites matching /src\/__tests__\/async-initialization.test.ts/i.
[verifier] New tests exit code: 1
```
