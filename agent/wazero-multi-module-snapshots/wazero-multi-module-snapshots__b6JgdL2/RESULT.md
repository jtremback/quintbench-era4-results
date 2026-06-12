# agent: wazero-multi-module-snapshots

- **trial:** `wazero-multi-module-snapshots__b6JgdL2`
- **reward:** **1**  (1 = all hidden tests pass, 0 = fail/timeout)
- **model:** `bedrock/us.anthropic.claude-sonnet-4-6`   **reasoning_effort:** `high`
- **steps:** 81   **cost (litellm):** $2.76
- **tokens:** completion 45765, reasoning 3803, cached 4778879

## Hidden-test result (verifier)
```
=== RUN   TestCoordinator_CaptureIncremental_NilBaseline_ReturnsError
--- PASS: TestCoordinator_CaptureIncremental_NilBaseline_ReturnsError (0.00s)
=== RUN   TestCoordinator_CaptureIncremental_WrongModuleCount_ReturnsError
--- PASS: TestCoordinator_CaptureIncremental_WrongModuleCount_ReturnsError (0.00s)
=== RUN   TestCoordinator_ConcurrentCapture_AllVersionsUnique
--- PASS: TestCoordinator_ConcurrentCapture_AllVersionsUnique (0.00s)
=== RUN   TestCoordinator_Version_ConsecutiveAcrossMixedOperations
--- PASS: TestCoordinator_Version_ConsecutiveAcrossMixedOperations (0.00s)
=== RUN   TestCoordinator_ExperimentalPackageConstructor
--- PASS: TestCoordinator_ExperimentalPackageConstructor (0.00s)
=== RUN   TestRegistry
--- PASS: TestRegistry (0.00s)
=== RUN   TestChain
--- PASS: TestChain (0.00s)
=== RUN   TestSummarizeFull
--- PASS: TestSummarizeFull (0.00s)
=== RUN   TestSummarizeIncremental
--- PASS: TestSummarizeIncremental (0.00s)
=== RUN   TestMarshalUnmarshal
--- PASS: TestMarshalUnmarshal (0.00s)
=== RUN   TestMarshalNil
--- PASS: TestMarshalNil (0.00s)
PASS
ok  	github.com/tetratelabs/wazero/experimental/snapshot	0.148s
[verifier] New tests exit code: 0
```
