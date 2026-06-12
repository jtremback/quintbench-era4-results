# Copyright 2024 Google Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Tests for grouped execution and synchronization in BaseTestClass."""

import shutil
import tempfile
import threading
import time
import unittest

from mobly import base_test
from mobly import config_parser
from mobly import records
from mobly import signals
from tests.lib import mock_controller


def _make_config(controller_configs=None, tmp_dir=None):
  """Creates a TestRunConfig with given controller configs."""
  if tmp_dir is None:
    tmp_dir = tempfile.mkdtemp()
  config = config_parser.TestRunConfig()
  config.summary_writer = records.TestSummaryWriter(
      tmp_dir + '/summary.yaml'
  )
  config.controller_configs = controller_configs or {}
  config.log_path = tmp_dir
  config.user_params = {}
  return config, tmp_dir


class BaseTestGroupedExecutionTest(unittest.TestCase):
  """Tests for the grouped execution feature of BaseTestClass."""

  def setUp(self):
    self.tmp_dirs = []

  def tearDown(self):
    for d in self.tmp_dirs:
      shutil.rmtree(d, ignore_errors=True)

  def make_config(self, controller_configs=None):
    config, tmp_dir = _make_config(controller_configs)
    self.tmp_dirs.append(tmp_dir)
    return config

  # =================== Mode Detection ===================

  def test_no_entries_mode_empty_configs(self):
    """Empty controller_configs -> no-entries mode."""
    config = self.make_config({})
    bt = base_test.BaseTestClass(config)
    bt._exec_entries = bt._parse_controller_entries()
    self.assertEqual(bt._determine_exec_mode(), base_test._MODE_NO_ENTRIES)

  def test_no_entries_mode_dict_without_group_or_id(self):
    """Dict entries with no 'group' or 'id' key -> no-entries (backward compat)."""
    config = self.make_config({'Dev': [{'serial': 'dev1'}, {'serial': 'dev2'}]})
    bt = base_test.BaseTestClass(config)
    bt._exec_entries = bt._parse_controller_entries()
    self.assertEqual(bt._determine_exec_mode(), base_test._MODE_NO_ENTRIES)

  def test_implicit_mode_detected_with_id(self):
    """Dict entries with 'id' key (no 'group') -> implicit mode."""
    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = base_test.BaseTestClass(config)
    bt._exec_entries = bt._parse_controller_entries()
    self.assertEqual(bt._determine_exec_mode(), base_test._MODE_IMPLICIT)

  def test_explicit_mode_detected(self):
    """Dict entries with 'group' key -> explicit mode."""
    config = self.make_config({
        'Dev': [{'group': 'g1', 'id': 'dev1'}, {'group': 'g2', 'id': 'dev2'}]
    })
    bt = base_test.BaseTestClass(config)
    bt._exec_entries = bt._parse_controller_entries()
    self.assertEqual(bt._determine_exec_mode(), base_test._MODE_EXPLICIT)

  def test_explicit_mode_if_any_entry_has_group(self):
    """Even one entry with 'group' triggers explicit mode."""
    config = self.make_config({
        'Dev': [{'id': 'dev1'}, {'group': 'g2', 'id': 'dev2'}]
    })
    bt = base_test.BaseTestClass(config)
    bt._exec_entries = bt._parse_controller_entries()
    self.assertEqual(bt._determine_exec_mode(), base_test._MODE_EXPLICIT)

  # =================== No-Entries Mode ===================

  def test_no_entries_global_setup_and_teardown_called(self):
    """global_setup and global_teardown run even in no-entries mode."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def global_setup(self):
        calls.append('global_setup')

      def global_teardown(self):
        calls.append('global_teardown')

      def test_func(self):
        calls.append('test')

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(calls, ['global_setup', 'test', 'global_teardown'])

  def test_no_entries_group_hooks_not_called(self):
    """group_setup and group_teardown are skipped in no-entries mode."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        calls.append('group_setup')

      def group_teardown(self, devices):
        calls.append('group_teardown')

      def test_func(self):
        calls.append('test')

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertNotIn('group_setup', calls)
    self.assertNotIn('group_teardown', calls)

  def test_no_entries_current_device_raises_in_test(self):
    """current_device raises RuntimeError in test methods in no-entries mode."""
    error = []

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        try:
          _ = self.current_device
        except (AttributeError, RuntimeError) as e:
          error.append(e)

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(error), 1)

  def test_no_entries_global_setup_failure_skips_tests(self):
    """If global_setup raises, tests are skipped but global_teardown still runs."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def global_setup(self):
        raise Exception('global_setup error')

      def global_teardown(self):
        calls.append('global_teardown')

      def test_func(self):
        calls.append('test')

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertNotIn('test', calls)
    self.assertIn('global_teardown', calls)

  def test_no_entries_global_setup_failure_records_under_global_setup(self):
    """global_setup failure is recorded under 'global_setup'."""

    class MyTest(base_test.BaseTestClass):

      def global_setup(self):
        raise Exception('global_setup error')

      def test_func(self):
        pass

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(bt.results.error), 1)
    self.assertEqual(bt.results.error[0].test_name, 'global_setup')

  def test_no_entries_setup_class_still_called(self):
    """setup_class is still called in no-entries mode (backward compat)."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def setup_class(self):
        calls.append('setup_class')

      def test_func(self):
        pass

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertIn('setup_class', calls)

  # =================== Implicit Mode ===================

  def test_implicit_group_setup_called_once_with_all_devices(self):
    """group_setup called once with all devices in implicit mode."""
    setup_calls = []

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        setup_calls.append(len(devices))

      def test_func(self):
        pass

    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = MyTest(config)
    bt.run()
    self.assertEqual(len(setup_calls), 1)
    self.assertEqual(setup_calls[0], 2)

  def test_implicit_test_runs_once(self):
    """Each test runs exactly once in implicit mode (not per participant)."""
    run_count = [0]

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        run_count[0] += 1

    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = MyTest(config)
    bt.run()
    self.assertEqual(run_count[0], 1)

  def test_implicit_current_device_is_first_device(self):
    """current_device_id in test is the first participant's id in implicit mode."""
    ids_seen = []

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        ids_seen.append(self.current_device_id)

    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = MyTest(config)
    bt.run()
    self.assertEqual(ids_seen, ['dev1'])

  def test_implicit_group_teardown_runs_even_on_test_failure(self):
    """group_teardown always runs in implicit mode."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def group_teardown(self, devices):
        calls.append('group_teardown')

      def test_func(self):
        raise Exception('test failed')

    config = self.make_config({'Dev': [{'id': 'dev1'}]})
    bt = MyTest(config)
    bt.run()
    self.assertIn('group_teardown', calls)

  def test_implicit_group_setup_false_skips_tests(self):
    """group_setup returning False skips tests but group_teardown still runs."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        return False

      def group_teardown(self, devices):
        calls.append('group_teardown')

      def test_func(self):
        calls.append('test')

    config = self.make_config({'Dev': [{'id': 'dev1'}]})
    bt = MyTest(config)
    bt.run()
    self.assertNotIn('test', calls)
    self.assertIn('group_teardown', calls)

  def test_implicit_group_setup_exception_skips_tests(self):
    """group_setup raising skips tests but group_teardown still runs."""
    calls = []

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        raise Exception('group_setup error')

      def group_teardown(self, devices):
        calls.append('group_teardown')

      def test_func(self):
        calls.append('test')

    config = self.make_config({'Dev': [{'id': 'dev1'}]})
    bt = MyTest(config)
    bt.run()
    self.assertNotIn('test', calls)
    self.assertIn('group_teardown', calls)

  def test_implicit_current_device_in_group_setup_is_first(self):
    """current_device_id in group_setup is the first participant's id."""
    setup_ids = []

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        setup_ids.append(self.current_device_id)

      def test_func(self):
        pass

    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = MyTest(config)
    bt.run()
    self.assertEqual(setup_ids, ['dev1'])

  # =================== Explicit Mode ===================

  def test_explicit_tests_run_per_participant(self):
    """Each test runs once per participant in explicit mode."""
    run_ids = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        with lock:
          run_ids.append(self.current_device_id)

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'dev1'},
            {'group': 'g1', 'id': 'dev2'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertEqual(sorted(run_ids), ['dev1', 'dev2'])

  def test_explicit_groups_get_separate_group_setup(self):
    """group_setup is called once per group in explicit mode."""
    setup_ids = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        with lock:
          setup_ids.append(self.current_device_id)

      def test_func(self):
        pass

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'g1dev1'},
            {'group': 'g2', 'id': 'g2dev1'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertIn('g1dev1', setup_ids)
    self.assertIn('g2dev1', setup_ids)
    self.assertEqual(len(setup_ids), 2)

  def test_explicit_group_teardown_always_runs_per_group(self):
    """group_teardown runs for each group even if tests fail."""
    teardown_count = [0]
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def group_teardown(self, devices):
        with lock:
          teardown_count[0] += 1

      def test_func(self):
        raise Exception('test failed')

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'dev1'},
            {'group': 'g2', 'id': 'dev2'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertEqual(teardown_count[0], 2)

  def test_explicit_group_setup_failure_skips_group_continues_others(self):
    """group_setup failure skips that group's tests, others continue."""
    test_ids = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        if self.current_device_id == 'dev_g1':
          raise Exception('g1 setup failed')

      def test_func(self):
        with lock:
          test_ids.append(self.current_device_id)

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'dev_g1'},
            {'group': 'g2', 'id': 'dev_g2'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertNotIn('dev_g1', test_ids)
    self.assertIn('dev_g2', test_ids)

  def test_explicit_result_records_use_original_method_name(self):
    """Result records use the original test method name, not '[id]' suffix."""

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        pass

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'dev1'},
            {'group': 'g1', 'id': 'dev2'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertEqual(len(bt.results.passed), 2)
    for record in bt.results.passed:
      self.assertEqual(record.test_name, 'test_func')

  def test_explicit_current_device_per_participant(self):
    """Each participant sees its own current_device_id in explicit mode."""
    seen = {}
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        dev_id = self.current_device_id
        with lock:
          seen[dev_id] = self.current_device

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'dev1'},
            {'group': 'g1', 'id': 'dev2'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertIn('dev1', seen)
    self.assertIn('dev2', seen)

  def test_explicit_current_device_in_group_setup_is_first_in_group(self):
    """current_device in group_setup is the first device in that group."""
    first_ids = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        with lock:
          first_ids.append(self.current_device_id)

      def test_func(self):
        pass

    config = self.make_config({
        'Dev': [
            {'group': 'g1', 'id': 'g1d1'},
            {'group': 'g1', 'id': 'g1d2'},
            {'group': 'g2', 'id': 'g2d1'},
        ]
    })
    bt = MyTest(config)
    bt.run()
    self.assertIn('g1d1', first_ids)
    self.assertIn('g2d1', first_ids)
    self.assertNotIn('g1d2', first_ids)

  def test_explicit_registered_objects_used_as_devices(self):
    """When objects can be paired 1:1 with entries, objects are used as devices."""
    group_devices = []
    lock = threading.Lock()
    my_config = [
        {'group': 'g1', 'id': 'dev1', 'serial': 'aaa'},
        {'group': 'g2', 'id': 'dev2', 'serial': 'bbb'},
    ]

    class MyTest(base_test.BaseTestClass):

      def setup_class(self):
        self.devs = self.register_controller(mock_controller)

      def group_setup(self, devices):
        with lock:
          group_devices.append(devices[0])

      def test_func(self):
        pass

    config = self.make_config(
        {mock_controller.MOBLY_CONTROLLER_CONFIG_NAME: my_config}
    )
    bt = MyTest(config)
    bt.run()
    # Devices should be controller objects, not raw dicts
    from tests.lib.mock_controller import MagicDevice
    for d in group_devices:
      self.assertIsInstance(d, MagicDevice)

  # =================== Synchronization ===================

  def test_synchronized_step_raises_outside_allowed_contexts(self):
    """synchronized_step outside group_setup/teardown/test raises TestError."""
    error = []

    class MyTest(base_test.BaseTestClass):

      def setup_class(self):
        try:
          self.synchronized_step('foo')
        except signals.TestError as e:
          error.append(e.details)

      def test_func(self):
        pass

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(error), 1)
    self.assertIn('synchronized_step', error[0])

  def test_synchronized_step_negative_timeout_raises_value_error(self):
    """synchronized_step with timeout<0 raises ValueError."""
    errors = []

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        try:
          self.synchronized_step('foo', timeout=-1)
        except ValueError as e:
          errors.append(e)

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(errors), 1)

  def test_synchronized_step_timeout_zero_raises_test_error(self):
    """synchronized_step with timeout=0 raises TestError."""
    errors = []

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        try:
          self.synchronized_step('foo', timeout=0)
        except signals.TestError as e:
          errors.append(e)

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(errors), 1)

  def test_synchronized_step_noop_in_implicit_mode(self):
    """synchronized_step is a no-op in implicit mode test methods."""
    passed = [False]

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        self.synchronized_step('checkpoint')  # Should not block
        passed[0] = True

    config = self.make_config({'Dev': [{'id': 'dev1'}, {'id': 'dev2'}]})
    bt = MyTest(config)
    bt.run()
    self.assertTrue(passed[0])

  def test_synchronized_step_noop_in_group_setup(self):
    """synchronized_step in group_setup is always a no-op."""
    passed = [False]

    class MyTest(base_test.BaseTestClass):

      def group_setup(self, devices):
        self.synchronized_step('foo')  # Should not block
        passed[0] = True

      def test_func(self):
        pass

    config = self.make_config({
        'Dev': [{'group': 'g1', 'id': 'dev1'}, {'group': 'g1', 'id': 'dev2'}]
    })
    bt = MyTest(config)
    bt.run()
    self.assertTrue(passed[0])

  def test_synchronized_step_barrier_in_explicit_mode(self):
    """All participants in a group synchronize at the step."""
    events = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        with lock:
          events.append(('before', self.current_device_id))
        self.synchronized_step('checkpoint')
        with lock:
          events.append(('after', self.current_device_id))

    config = self.make_config({
        'Dev': [{'group': 'g1', 'id': 'dev1'}, {'group': 'g1', 'id': 'dev2'}]
    })
    bt = MyTest(config)
    bt.run()
    self.assertEqual(len(bt.results.passed), 2)
    befores = [e for e in events if e[0] == 'before']
    afters = [e for e in events if e[0] == 'after']
    self.assertEqual(len(befores), 2)
    self.assertEqual(len(afters), 2)

  def test_synchronized_step_timeout_releases_waiters(self):
    """Barrier timeout releases all waiters with TestError."""
    errors = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        if self.current_device_id == 'dev1':
          try:
            self.synchronized_step('checkpoint', timeout=0.1)
          except signals.TestError as e:
            with lock:
              errors.append(e)
        else:
          time.sleep(1.0)  # dev2 won't reach checkpoint in time

    config = self.make_config({
        'Dev': [{'group': 'g1', 'id': 'dev1'}, {'group': 'g1', 'id': 'dev2'}]
    })
    bt = MyTest(config)
    bt.run()
    self.assertGreaterEqual(len(errors), 1)

  def test_synchronized_context_syncs_on_entry(self):
    """synchronized_context syncs on entry, body executes after all arrive."""
    entered = []
    lock = threading.Lock()

    class MyTest(base_test.BaseTestClass):

      def test_func(self):
        with self.synchronized_context('ctx'):
          with lock:
            entered.append(self.current_device_id)

    config = self.make_config({
        'Dev': [{'group': 'g1', 'id': 'dev1'}, {'group': 'g1', 'id': 'dev2'}]
    })
    bt = MyTest(config)
    bt.run()
    self.assertEqual(sorted(entered), ['dev1', 'dev2'])
    self.assertEqual(len(bt.results.passed), 2)

  # =================== current_device context ===================

  def test_current_device_raises_outside_test_methods(self):
    """current_device raises AttributeError outside hooks."""
    error = []

    class MyTest(base_test.BaseTestClass):

      def setup_class(self):
        try:
          _ = self.current_device
        except AttributeError as e:
          error.append(e)

      def test_func(self):
        pass

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(error), 1)

  def test_current_device_id_raises_in_global_setup(self):
    """current_device_id raises AttributeError in global_setup."""
    error = []

    class MyTest(base_test.BaseTestClass):

      def global_setup(self):
        try:
          _ = self.current_device_id
        except AttributeError as e:
          error.append(e)

      def test_func(self):
        pass

    bt = MyTest(self.make_config({}))
    bt.run()
    self.assertEqual(len(error), 1)


if __name__ == '__main__':
  unittest.main()
