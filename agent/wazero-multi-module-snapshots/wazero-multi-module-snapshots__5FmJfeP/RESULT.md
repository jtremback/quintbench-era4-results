# agent: wazero-multi-module-snapshots

- **trial:** `wazero-multi-module-snapshots__5FmJfeP`
- **reward:** **1**  (1 = all hidden tests pass, 0 = fail/timeout)
- **model:** `bedrock/us.anthropic.claude-sonnet-4-6`   **reasoning_effort:** `high`
- **steps:** 84   **cost (litellm):** $3.30
- **tokens:** completion 60422, reasoning 5419, cached 5511039

## Hidden-test result (verifier)
```
=== RUN   TestCoordinator_CaptureIncremental_NilBaseline_ReturnsError
--- PASS: TestCoordinator_CaptureIncremental_NilBaseline_ReturnsError (0.00s)
=== RUN   TestCoordinator_CaptureIncremental_WrongModuleCount_ReturnsError
--- PASS: TestCoordinator_CaptureIncremental_WrongModuleCount_ReturnsError (0.00s)
=== RUN   TestCoordinator_ConcurrentCapture_AllVersionsUnique
--- PASS: TestCoordinator_ConcurrentCapture_AllVersionsUnique (0.10s)
=== RUN   TestCoordinator_Version_ConsecutiveAcrossMixedOperations
--- PASS: TestCoordinator_Version_ConsecutiveAcrossMixedOperations (0.00s)
=== RUN   TestCoordinator_ExperimentalPackageConstructor
--- PASS: TestCoordinator_ExperimentalPackageConstructor (0.00s)
=== RUN   TestSummarize_Full
--- PASS: TestSummarize_Full (0.00s)
=== RUN   TestSummarize_Incremental
--- PASS: TestSummarize_Incremental (0.00s)
=== RUN   TestChain
--- PASS: TestChain (0.01s)
=== RUN   TestMarshalUnmarshal
--- PASS: TestMarshalUnmarshal (0.00s)
=== RUN   TestMarshalUnmarshal_IncrementalDecoded
--- PASS: TestMarshalUnmarshal_IncrementalDecoded (0.00s)
=== RUN   TestRegistry
--- PASS: TestRegistry (0.00s)
PASS
ok  	github.com/tetratelabs/wazero/experimental/snapshot	0.769s
[verifier] New tests exit code: 0
```
