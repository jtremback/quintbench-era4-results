"""Tests for group execution and synchronization features."""

import copy
import os
import shutil
import tempfile
import threading
import unittest
from unittest import mock

from mobly import base_test
from mobly import config_parser
from mobly import records
from mobly import signals


def make_test_config(controller_configs):
    """Create a TestRunConfig with the given controller_configs."""
    tmp_dir = tempfile.mkdtemp()
    cfg = config_parser.TestRunConfig()
    summary_file = os.path.join(tmp_dir, 'summary.yaml')
    cfg.summary_writer = records.TestSummaryWriter(summary_file)
    cfg.controller_configs = controller_configs
    cfg.log_path = tmp_dir
    cfg.user_params = {}
    cfg.reporter = mock.MagicMock()
    cfg.test_bed_name = 'SomeBed'
    cfg.testbed_name = 'SomeBed'
    cfg.test_class_name_suffix = None
    return cfg, tmp_dir


class GroupExecutionNoEntriesTest(unittest.TestCase):
    """Tests for no-entries mode (backward compat)."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config({})

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_no_entries_runs_tests_normally(self):
        """No entries mode: tests run normally."""
        ran = []

        class MyTest(base_test.BaseTestClass):
            def test_a(self):
                ran.append('test_a')

            def test_b(self):
                ran.append('test_b')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(ran, ['test_a', 'test_b'])
        self.assertEqual(len(bt.results.passed), 2)

    def test_global_setup_and_teardown_run(self):
        """global_setup and global_teardown run even in no-entries mode."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                called.append('global_setup')

            def global_teardown(self):
                called.append('global_teardown')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(called, ['global_setup', 'test_x', 'global_teardown'])

    def test_global_setup_error_skips_tests_but_runs_teardown(self):
        """global_setup error: no tests, but global_teardown runs."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                called.append('global_setup')
                raise RuntimeError('setup failed')

            def global_teardown(self):
                called.append('global_teardown')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('global_setup', called)
        self.assertNotIn('test_x', called)
        self.assertIn('global_teardown', called)
        # Error should be recorded
        self.assertEqual(len(bt.results.error), 1)
        self.assertEqual(bt.results.error[0].test_name, 'global_setup')

    def test_current_device_raises_in_no_entries_mode(self):
        """current_device raises in test methods when there are no entries."""
        error_type = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                try:
                    _ = self.current_device
                except AttributeError as e:
                    error_type.append('AttributeError')
                except RuntimeError as e:
                    error_type.append('RuntimeError')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertTrue(len(error_type) == 1)
        self.assertIn(error_type[0], ('AttributeError', 'RuntimeError'))

    def test_current_device_raises_outside_test_context(self):
        """current_device raises outside group_setup/teardown/test methods."""
        bt = base_test.BaseTestClass.__new__(base_test.BaseTestClass)
        bt.__init__(self.cfg)
        with self.assertRaises((AttributeError, RuntimeError)):
            _ = bt.current_device

    def test_synchronized_step_raises_outside_valid_context(self):
        """synchronized_step raises outside valid context."""
        bt = base_test.BaseTestClass.__new__(base_test.BaseTestClass)
        bt.__init__(self.cfg)
        with self.assertRaises(signals.TestError) as ctx:
            bt.synchronized_step('my_step')
        self.assertIn('synchronized_step', str(ctx.exception.details))

    def test_synchronized_step_noop_in_no_entries_test(self):
        """synchronized_step is a no-op in test methods in no-entries mode."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                self.synchronized_step('step1')
                called.append('after_step')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('after_step', called)
        self.assertEqual(len(bt.results.passed), 1)


class GroupExecutionImplicitTest(unittest.TestCase):
    """Tests for implicit mode (entries exist, no 'group' key)."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config([
            {'id': 'dev1'},
            {'id': 'dev2'},
        ])

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_implicit_mode_group_setup_teardown(self):
        """Implicit mode: group_setup and group_teardown run once."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                called.append('global_setup')

            def group_setup(self, devices):
                called.append(f'group_setup({len(devices)} devices)')

            def group_teardown(self, devices):
                called.append(f'group_teardown({len(devices)} devices)')

            def global_teardown(self):
                called.append('global_teardown')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(called, [
            'global_setup',
            'group_setup(2 devices)',
            'test_x',
            'group_teardown(2 devices)',
            'global_teardown',
        ])

    def test_implicit_mode_current_device_is_first_device(self):
        """In implicit mode, current_device = first entry in group."""
        devices_seen = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                devices_seen.append(self.current_device)

        bt = MyTest(self.cfg)
        bt.run()
        # First entry: {'id': 'dev1'}
        self.assertEqual(len(devices_seen), 1)
        self.assertEqual(devices_seen[0], {'id': 'dev1'})

    def test_implicit_mode_current_device_id(self):
        """In implicit mode, current_device_id = first entry's id."""
        ids_seen = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                ids_seen.append(self.current_device_id)

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(ids_seen, ['dev1'])

    def test_implicit_mode_tests_run_once(self):
        """In implicit mode, each test runs once total."""
        run_count = [0]

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                run_count[0] += 1

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(run_count[0], 1)

    def test_implicit_mode_group_setup_failure_skips_tests(self):
        """group_setup returning False skips tests."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                called.append('group_setup')
                return False

            def group_teardown(self, devices):
                called.append('group_teardown')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('group_setup', called)
        self.assertNotIn('test_x', called)
        self.assertIn('group_teardown', called)

    def test_implicit_mode_group_setup_error_skips_tests_runs_teardown(self):
        """group_setup exception skips tests but runs group_teardown."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                called.append('group_setup')
                raise RuntimeError('setup error')

            def group_teardown(self, devices):
                called.append('group_teardown')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('group_setup', called)
        self.assertNotIn('test_x', called)
        self.assertIn('group_teardown', called)

    def test_implicit_mode_group_teardown_runs_even_if_tests_fail(self):
        """group_teardown runs even if tests fail."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def group_teardown(self, devices):
                called.append('group_teardown')

            def test_x(self):
                raise RuntimeError('test failed')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('group_teardown', called)

    def test_implicit_mode_current_device_in_group_setup(self):
        """group_setup can access current_device (first device)."""
        devices_in_setup = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                devices_in_setup.append(self.current_device)

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(len(devices_in_setup), 1)
        self.assertEqual(devices_in_setup[0], {'id': 'dev1'})

    def test_implicit_synchronized_step_noop(self):
        """synchronized_step is no-op in implicit mode."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                self.synchronized_step('step')
                called.append('after')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('after', called)


class GroupExecutionExplicitTest(unittest.TestCase):
    """Tests for explicit mode (entries have 'group' key)."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
            {'group': 'g2', 'id': 'p3'},
        ])

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_explicit_mode_group_setup_per_group(self):
        """Explicit mode: group_setup called once per group."""
        calls = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                calls.append(('setup', self.current_device_id))

            def group_teardown(self, devices):
                calls.append(('teardown', self.current_device_id))

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # Should have setup/teardown for each group
        setup_calls = [c for c in calls if c[0] == 'setup']
        teardown_calls = [c for c in calls if c[0] == 'teardown']
        self.assertEqual(len(setup_calls), 2)  # g1 and g2
        self.assertEqual(len(teardown_calls), 2)  # g1 and g2

    def test_explicit_mode_tests_run_per_participant(self):
        """Explicit mode: test runs once per participant."""
        participant_ids = []
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                with lock:
                    participant_ids.append(self.current_device_id)

        bt = MyTest(self.cfg)
        bt.run()
        # 3 participants total (2 in g1, 1 in g2)
        self.assertEqual(len(participant_ids), 3)
        self.assertCountEqual(participant_ids, ['p1', 'p2', 'p3'])

    def test_explicit_mode_result_records_keep_original_name(self):
        """Result records use the original test method name."""
        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # 3 records (one per participant), all named 'test_x'
        self.assertEqual(len(bt.results.passed), 3)
        for record in bt.results.passed:
            self.assertEqual(record.test_name, 'test_x')

    def test_explicit_mode_current_device_per_participant(self):
        """In explicit mode, current_device is the participant's device."""
        devices_seen = []
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                with lock:
                    devices_seen.append(self.current_device)

        bt = MyTest(self.cfg)
        bt.run()
        # 3 participants: p1, p2, p3 (raw entries since no objects registered)
        self.assertEqual(len(devices_seen), 3)
        self.assertCountEqual(
            [d['id'] for d in devices_seen],
            ['p1', 'p2', 'p3']
        )

    def test_explicit_mode_group_setup_failure_skips_group(self):
        """group_setup failure skips that group but other groups continue."""
        setup_calls = []
        test_ids = []
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                group_id = self.current_device_id
                setup_calls.append(group_id)
                # Fail g1, allow g2
                if group_id == 'p1':  # first of g1
                    return False

            def test_x(self):
                with lock:
                    test_ids.append(self.current_device_id)

        bt = MyTest(self.cfg)
        bt.run()
        # setup was called for both groups
        self.assertEqual(len(setup_calls), 2)
        # tests only ran for g2 (p3)
        self.assertNotIn('p1', test_ids)
        self.assertNotIn('p2', test_ids)
        self.assertIn('p3', test_ids)

    def test_explicit_mode_group_teardown_always_runs(self):
        """group_teardown runs even if group_setup failed or tests failed."""
        teardown_count = [0]
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                if self.current_device_id == 'p1':
                    raise RuntimeError('g1 setup failed')

            def group_teardown(self, devices):
                with lock:
                    teardown_count[0] += 1

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # Both groups should have their teardown called
        self.assertEqual(teardown_count[0], 2)

    def test_explicit_mode_global_teardown_runs(self):
        """global_teardown runs after all groups in explicit mode."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_teardown(self):
                called.append('global_teardown')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('global_teardown', called)

    def test_synchronized_step_blocks_until_all_arrive(self):
        """synchronized_step blocks until all participants arrive."""
        arrival_order = []
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                pid = self.current_device_id
                if pid == 'p1':
                    import time
                    time.sleep(0.05)  # p1 arrives later
                with lock:
                    arrival_order.append(pid)
                # After barrier, all should have appended
                self.synchronized_step('checkpoint')

        # Use only 2-participant config
        cfg, tmp = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])
        try:
            bt = MyTest(cfg)
            bt.run()
            self.assertEqual(len(bt.results.passed), 2)
        finally:
            shutil.rmtree(tmp)

    def test_synchronized_step_reuse_creates_new_barrier(self):
        """Calling synchronized_step twice with same name creates new barrier."""
        call_count = [0]
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                self.synchronized_step('step1')
                with lock:
                    call_count[0] += 1
                self.synchronized_step('step1')  # second call, new barrier

        cfg, tmp = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])
        try:
            bt = MyTest(cfg)
            bt.run()
            # Both participants ran the test
            self.assertEqual(len(bt.results.passed), 2)
        finally:
            shutil.rmtree(tmp)

    def test_synchronized_step_timeout_raises_test_error(self):
        """synchronized_step with timeout raises TestError on timeout."""
        error_details = []
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                pid = self.current_device_id
                if pid == 'p1':
                    # Only p1 waits at barrier, p2 never arrives
                    try:
                        self.synchronized_step('step', timeout=0.1)
                    except signals.TestError as e:
                        with lock:
                            error_details.append(e.details)

        cfg, tmp = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])
        try:
            bt = MyTest(cfg)
            bt.run()
            # p1's test should have recorded the timeout error
            self.assertTrue(len(error_details) > 0 or len(bt.results.error) > 0)
        finally:
            shutil.rmtree(tmp)

    def test_synchronized_step_zero_timeout_raises_test_error(self):
        """synchronized_step with timeout=0 raises TestError immediately."""
        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                self.synchronized_step('step', timeout=0)

        bt = MyTest(self.cfg)
        bt.run()
        self.assertTrue(len(bt.results.error) + len(bt.results.failed) > 0)

    def test_synchronized_step_negative_timeout_raises_value_error(self):
        """synchronized_step with timeout<0 raises ValueError."""
        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                self.synchronized_step('step', timeout=-1)

        bt = MyTest(self.cfg)
        bt.run()
        self.assertTrue(len(bt.results.error) > 0)

    def test_synchronized_context_syncs_on_entry(self):
        """synchronized_context syncs on entry."""
        count = [0]
        lock = threading.Lock()

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                with self.synchronized_context('ctx'):
                    with lock:
                        count[0] += 1

        cfg, tmp = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])
        try:
            bt = MyTest(cfg)
            bt.run()
            self.assertEqual(count[0], 2)
        finally:
            shutil.rmtree(tmp)

    def test_synchronized_step_noop_in_group_setup(self):
        """synchronized_step never blocks in group_setup."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                self.synchronized_step('step')  # should not block
                called.append('group_setup_done')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # Should have been called for each group
        self.assertEqual(called.count('group_setup_done'), 2)

    def test_synchronized_step_noop_in_group_teardown(self):
        """synchronized_step never blocks in group_teardown."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def group_teardown(self, devices):
                self.synchronized_step('step')  # should not block
                called.append('group_teardown_done')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(called.count('group_teardown_done'), 2)

    def test_current_device_in_group_setup_is_first_device(self):
        """group_setup: current_device is first device of the group."""
        first_devices = {}

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                d = self.current_device
                first_devices[self.current_device_id] = d

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # g1's first device is p1's entry, g2's first device is p3's entry
        self.assertIn('p1', first_devices)
        self.assertIn('p3', first_devices)

    def test_current_device_outside_valid_context_raises(self):
        """current_device raises outside group_setup/teardown/test."""
        bt = base_test.BaseTestClass.__new__(base_test.BaseTestClass)
        bt.__init__(self.cfg)
        with self.assertRaises(AttributeError):
            _ = bt.current_device


class GroupExecutionObjectPairingTest(unittest.TestCase):
    """Tests for device/object pairing."""

    def tearDown(self):
        if hasattr(self, 'tmp_dir'):
            shutil.rmtree(self.tmp_dir)

    def test_raw_entries_used_when_no_objects_registered(self):
        """Use raw entries when no controller objects registered."""
        devices_seen = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                devices_seen.extend(devices)

            def test_x(self):
                pass

        cfg, self.tmp_dir = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])
        bt = MyTest(cfg)
        bt.run()
        # Raw entries since no objects registered
        self.assertEqual(len(devices_seen), 2)
        self.assertEqual(devices_seen[0], {'group': 'g1', 'id': 'p1'})
        self.assertEqual(devices_seen[1], {'group': 'g1', 'id': 'p2'})


class GlobalSetupErrorTest(unittest.TestCase):
    """Tests for global_setup error handling."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config([
            {'group': 'g1', 'id': 'p1'},
        ])

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_global_setup_error_runs_no_groups(self):
        """global_setup error: no groups run."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                raise RuntimeError('global setup failed')

            def group_setup(self, devices):
                called.append('group_setup')

            def test_x(self):
                called.append('test_x')

        bt = MyTest(self.cfg)
        bt.run()
        self.assertNotIn('group_setup', called)
        self.assertNotIn('test_x', called)

    def test_global_setup_error_records_under_global_setup(self):
        """global_setup error records under 'global_setup'."""
        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                raise RuntimeError('global setup failed')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        errors = [r for r in bt.results.error if r.test_name == 'global_setup']
        self.assertEqual(len(errors), 1)

    def test_global_setup_error_global_teardown_runs(self):
        """global_setup error: global_teardown still runs."""
        called = []

        class MyTest(base_test.BaseTestClass):
            def global_setup(self):
                raise RuntimeError('global setup failed')

            def global_teardown(self):
                called.append('global_teardown')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        self.assertIn('global_teardown', called)


if __name__ == '__main__':
    unittest.main()


class ExpectErrorAttributionTest(unittest.TestCase):
    """Tests that expect errors are attributed to the correct participant."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'group': 'g1', 'id': 'p2'},
        ])

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_expect_failure_attributed_to_correct_participant(self):
        """Expect failures go to the correct participant's record."""
        from mobly import expects

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                if self.current_device_id == 'p1':
                    expects.expect_true(False, 'p1 failed')

        bt = MyTest(self.cfg)
        bt.run()
        # p1 should have failed, p2 should have passed
        failed_names = [r.test_name for r in bt.results.failed]
        passed_names = [r.test_name for r in bt.results.passed]
        self.assertEqual(len(failed_names), 1)
        self.assertEqual(len(passed_names), 1)


class DefaultGroupTest(unittest.TestCase):
    """Tests for entries without explicit group key (defaults to 'default')."""

    def tearDown(self):
        if hasattr(self, 'tmp_dir'):
            shutil.rmtree(self.tmp_dir)

    def test_explicit_no_group_key_uses_default_group(self):
        """Entry without 'group' key defaults to 'default' group."""
        setup_counts = [0]

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                setup_counts[0] += 1

            def test_x(self):
                pass

        # Mix: one with 'group', one without
        self.cfg, self.tmp_dir = make_test_config([
            {'group': 'g1', 'id': 'p1'},
            {'id': 'p2'},  # no 'group' -> defaults to 'default'
        ])
        bt = MyTest(self.cfg)
        bt.run()
        # Two groups: 'g1' and 'default'
        self.assertEqual(setup_counts[0], 2)

    def test_implicit_default_group_name(self):
        """In implicit mode, group is named 'default'."""
        setup_group_devices = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                setup_group_devices.extend(devices)

            def test_x(self):
                pass

        self.cfg, self.tmp_dir = make_test_config([
            {'id': 'p1'},
            {'id': 'p2'},
        ])
        bt = MyTest(self.cfg)
        bt.run()
        # All devices in the default group
        self.assertEqual(len(setup_group_devices), 2)


class SynchronizedStepContextValidationTest(unittest.TestCase):
    """Tests for synchronized_step context validation."""

    def setUp(self):
        self.cfg, self.tmp_dir = make_test_config({})

    def tearDown(self):
        shutil.rmtree(self.tmp_dir)

    def test_synchronized_step_in_setup_class_raises(self):
        """synchronized_step in setup_class raises TestError."""
        class MyTest(base_test.BaseTestClass):
            def setup_class(self):
                self.synchronized_step('step')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        # setup_class failure recorded
        errors = [r for r in bt.results.error if r.test_name == 'setup_class']
        self.assertEqual(len(errors), 1)

    def test_synchronized_step_in_teardown_class_raises(self):
        """synchronized_step in teardown_class raises TestError."""
        class MyTest(base_test.BaseTestClass):
            def teardown_class(self):
                self.synchronized_step('step')

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        errors = [r for r in bt.results.error if r.test_name == 'teardown_class']
        self.assertEqual(len(errors), 1)

    def test_synchronized_step_details_contains_synchronized_step(self):
        """synchronized_step error details contain 'synchronized_step'."""
        details = []

        class MyTest(base_test.BaseTestClass):
            def setup_class(self):
                try:
                    self.synchronized_step('step')
                except signals.TestError as e:
                    details.append(e.details)
                    raise

            def test_x(self):
                pass

        bt = MyTest(self.cfg)
        bt.run()
        self.assertTrue(len(details) > 0)
        self.assertIn('synchronized_step', details[0])


class NonDictEntryTest(unittest.TestCase):
    """Tests for non-dict config entries."""

    def tearDown(self):
        if hasattr(self, 'tmp_dir'):
            shutil.rmtree(self.tmp_dir)

    def test_non_dict_entry_defaults_to_default_group(self):
        """Non-dict entries go to 'default' group."""
        devices_in_setup = []

        class MyTest(base_test.BaseTestClass):
            def group_setup(self, devices):
                devices_in_setup.extend(devices)

            def test_x(self):
                pass

        self.cfg, self.tmp_dir = make_test_config(['device_serial_1', 'device_serial_2'])
        bt = MyTest(self.cfg)
        bt.run()
        # Both entries in one default group
        self.assertEqual(len(devices_in_setup), 2)
        self.assertEqual(devices_in_setup[0], 'device_serial_1')
        self.assertEqual(devices_in_setup[1], 'device_serial_2')

    def test_non_dict_entry_id_is_none(self):
        """Non-dict entries have id=None."""
        ids = []

        class MyTest(base_test.BaseTestClass):
            def test_x(self):
                ids.append(self.current_device_id)

        self.cfg, self.tmp_dir = make_test_config(['device_serial_1'])
        bt = MyTest(self.cfg)
        bt.run()
        self.assertEqual(ids, [None])
