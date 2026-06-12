# agent: wazero-multi-module-snapshots

- **trial:** `wazero-multi-module-snapshots__PusExgC`
- **reward:** **0**  (1 = all hidden tests pass, 0 = fail/timeout)
- **model:** `bedrock/us.anthropic.claude-sonnet-4-6`   **reasoning_effort:** `default`
- **steps:** 90   **cost (litellm):** $2.28
- **tokens:** completion 36723, reasoning 0, cached 4161008

## Hidden-test result (verifier)
```
--- PASS: TestCoordinator_ConcurrentCapture_AllVersionsUnique (0.02s)
=== RUN   TestCoordinator_Version_ConsecutiveAcrossMixedOperations
--- PASS: TestCoordinator_Version_ConsecutiveAcrossMixedOperations (0.01s)
=== RUN   TestCoordinator_ExperimentalPackageConstructor
--- PASS: TestCoordinator_ExperimentalPackageConstructor (0.00s)
=== RUN   TestSummarize_Full
--- PASS: TestSummarize_Full (0.00s)
=== RUN   TestSummarize_Incremental
--- PASS: TestSummarize_Incremental (0.00s)
=== RUN   TestChain_BasicOperations
--- PASS: TestChain_BasicOperations (0.00s)
=== RUN   TestMarshalUnmarshal
--- PASS: TestMarshalUnmarshal (0.01s)
=== RUN   TestMarshalSnapshot_Nil
--- PASS: TestMarshalSnapshot_Nil (0.00s)
=== RUN   TestRegistry_RegisterGetUnregister
--- PASS: TestRegistry_RegisterGetUnregister (0.00s)
=== RUN   TestRegistry_Concurrent
--- PASS: TestRegistry_Concurrent (0.01s)
=== RUN   TestCoordinator_Concurrent
--- PASS: TestCoordinator_Concurrent (0.11s)
FAIL
FAIL	github.com/tetratelabs/wazero/experimental/snapshot	1.167s
FAIL
[verifier] New tests exit code: 1
```
