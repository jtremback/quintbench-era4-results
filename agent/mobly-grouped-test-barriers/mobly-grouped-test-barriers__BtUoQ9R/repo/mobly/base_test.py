# Copyright 2016 Google Inc.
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

import collections
import concurrent.futures
import threading
import contextlib
import copy
import functools
import inspect
import logging
import os
import re
import sys

from mobly import controller_manager
from mobly import expects
from mobly import records
from mobly import runtime_test_info
from mobly import signals
from mobly import utils

# Macro strings for test result reporting.
TEST_CASE_TOKEN = '[Test]'
RESULT_LINE_TEMPLATE = TEST_CASE_TOKEN + ' %s %s'
TEST_SELECTOR_REGEX_PREFIX = 're:'

TEST_STAGE_BEGIN_LOG_TEMPLATE = '[{parent_token}]#{child_token} >>> BEGIN >>>'
TEST_STAGE_END_LOG_TEMPLATE = '[{parent_token}]#{child_token} <<< END <<<'

# Names of execution stages, in the order they happen during test runs.
STAGE_NAME_PRE_RUN = 'pre_run'
STAGE_NAME_SETUP_CLASS = 'setup_class'
STAGE_NAME_SETUP_TEST = 'setup_test'
STAGE_NAME_TEARDOWN_TEST = 'teardown_test'
STAGE_NAME_TEARDOWN_CLASS = 'teardown_class'
STAGE_NAME_CLEAN_UP = 'clean_up'

# Attribute names
ATTR_REPEAT_CNT = '_repeat_count'
ATTR_MAX_RETRY_CNT = '_max_retry_count'
ATTR_MAX_CONSEC_ERROR = '_max_consecutive_error'

# Stage names for grouped execution
STAGE_NAME_GLOBAL_SETUP = 'global_setup'
STAGE_NAME_GLOBAL_TEARDOWN = 'global_teardown'
STAGE_NAME_GROUP_SETUP = 'group_setup'
STAGE_NAME_GROUP_TEARDOWN = 'group_teardown'

# Execution modes for grouped tests
_MODE_NO_ENTRIES = 'no_entries'
_MODE_IMPLICIT = 'implicit'
_MODE_EXPLICIT = 'explicit'

# Sentinel for unset thread-local properties
_UNSET = object()


class Error(Exception):
  """Raised for exceptions that occurred in BaseTestClass."""


def repeat(count, max_consecutive_error=None):
  """Decorator for repeating a test case multiple times.

  The BaseTestClass will execute the test cases annotated with this decorator
  the specified number of time.

  This decorator only stores the information needed for the repeat. It does not
  execute the repeat.

  Args:
    count: int, the total number of times to execute the decorated test case.
    max_consecutive_error: int, the maximum number of consecutively failed
      iterations allowed. If reached, the remaining iterations is abandoned.
      By default this is not enabled.

  Returns:
    The wrapped test function.

  Raises:
    ValueError, if the user input is invalid.
  """
  if count <= 1:
    raise ValueError(
        f'The `count` for `repeat` must be larger than 1, got "{count}".'
    )

  if max_consecutive_error is not None and max_consecutive_error > count:
    raise ValueError(
        f'The `max_consecutive_error` ({max_consecutive_error}) for `repeat` '
        f'must be smaller than `count` ({count}).'
    )

  def _outer_decorator(func):
    setattr(func, ATTR_REPEAT_CNT, count)
    setattr(func, ATTR_MAX_CONSEC_ERROR, max_consecutive_error)

    @functools.wraps(func)
    def _wrapper(*args):
      func(*args)

    return _wrapper

  return _outer_decorator


def retry(max_count):
  """Decorator for retrying a test case until it passes.

  The BaseTestClass will keep executing the test cases annotated with this
  decorator until the test passes, or the maxinum number of iterations have
  been met.

  This decorator only stores the information needed for the retry. It does not
  execute the retry.

  Args:
    max_count: int, the maximum number of times to execute the decorated test
      case.

  Returns:
    The wrapped test function.

  Raises:
    ValueError, if the user input is invalid.
  """
  if max_count <= 1:
    raise ValueError(
        f'The `max_count` for `retry` must be larger than 1, got "{max_count}".'
    )

  def _outer_decorator(func):
    setattr(func, ATTR_MAX_RETRY_CNT, max_count)

    @functools.wraps(func)
    def _wrapper(*args):
      func(*args)

    return _wrapper

  return _outer_decorator


class BaseTestClass:
  """Base class for all test classes to inherit from.

  This class gets all the controller objects from test_runner and executes
  the tests requested within itself.

  Most attributes of this class are set at runtime based on the configuration
  provided.

  The default logger in logging module is set up for each test run. If you
  want to log info to the test run output file, use `logging` directly, like
  `logging.info`.

  Attributes:
    tests: A list of strings, each representing a test method name.
    TAG: A string used to refer to a test class. Default is the test class
      name.
    results: A records.TestResult object for aggregating test results from
      the execution of tests.
    controller_configs: dict, controller configs provided by the user via
      test bed config.
    current_test_info: RuntimeTestInfo, runtime information on the test
      currently being executed.
    root_output_path: string, storage path for output files associated with
      the entire test run. A test run can have multiple test class
      executions. This includes the test summary and Mobly log files.
    log_path: string, storage path for files specific to a single test
      class execution.
    test_bed_name: [Deprecated, use 'testbed_name' instead]
      string, the name of the test bed used by a test run.
    testbed_name: string, the name of the test bed used by a test run.
    user_params: dict, custom parameters from user, to be consumed by
      the test logic.
  """

  # Explicitly set the type since we set this to `None` in between
  # test cases executions when there's no active test. However, since
  # it is safe for clients to call at any point during normal execution
  # of a Mobly test, we avoid using the `Optional` type hint for convenience.
  @property
  def current_test_info(self):
    """RuntimeTestInfo for the currently executing test/stage (thread-local)."""
    return getattr(self._thread_local, '_current_test_info', None)

  @current_test_info.setter
  def current_test_info(self, value):
    self._thread_local._current_test_info = value

  TAG = None

  def __init__(self, configs):
    """Constructor of BaseTestClass.

    The constructor takes a config_parser.TestRunConfig object and which has
    all the information needed to execute this test class, like log_path
    and controller configurations. For details, see the definition of class
    config_parser.TestRunConfig.

    Args:
      configs: A config_parser.TestRunConfig object.
    """
    self.tests = []
    class_identifier = self.__class__.__name__
    if configs.test_class_name_suffix:
      class_identifier = '%s_%s' % (
          class_identifier,
          configs.test_class_name_suffix,
      )
    if self.TAG is None:
      self.TAG = class_identifier
    # Set params.
    self.root_output_path = configs.log_path
    self.log_path = os.path.join(self.root_output_path, class_identifier)
    utils.create_dir(self.log_path)
    # Deprecated, use 'testbed_name'
    self.test_bed_name = configs.test_bed_name
    self.testbed_name = configs.testbed_name
    self.user_params = configs.user_params
    self.results = records.TestResult()
    self.summary_writer = configs.summary_writer
    self._generated_test_table = collections.OrderedDict()
    self._controller_manager = controller_manager.ControllerManager(
        class_name=self.TAG, controller_configs=configs.controller_configs
    )
    self.controller_configs = self._controller_manager.controller_configs
    # Thread-local storage for grouped execution context.
    self._thread_local = threading.local()
    # Barrier synchronization for synchronized_step.
    self._barriers = {}
    self._barriers_lock = threading.Lock()
    # Map of group_name -> participant count for barrier sizing.
    self._group_participant_counts = {}

  def unpack_userparams(
      self, req_param_names=None, opt_param_names=None, **kwargs
  ):
    """An optional function that unpacks user defined parameters into
    individual variables.

    After unpacking, the params can be directly accessed with self.xxx.

    If a required param is not provided, an exception is raised. If an
    optional param is not provided, a warning line will be logged.

    To provide a param, add it in the config file or pass it in as a kwarg.
    If a param appears in both the config file and kwarg, the value in the
    config file is used.

    User params from the config file can also be directly accessed in
    self.user_params.

    Args:
      req_param_names: A list of names of the required user params.
      opt_param_names: A list of names of the optional user params.
      **kwargs: Arguments that provide default values.
        e.g. unpack_userparams(required_list, opt_list, arg_a='hello')
        self.arg_a will be 'hello' unless it is specified again in
        required_list or opt_list.

    Raises:
      Error: A required user params is not provided.
    """
    req_param_names = req_param_names or []
    opt_param_names = opt_param_names or []
    for k, v in kwargs.items():
      if k in self.user_params:
        v = self.user_params[k]
      setattr(self, k, v)
    for name in req_param_names:
      if hasattr(self, name):
        continue
      if name not in self.user_params:
        raise Error(
            'Missing required user param "%s" in test configuration.' % name
        )
      setattr(self, name, self.user_params[name])
    for name in opt_param_names:
      if hasattr(self, name):
        continue
      if name in self.user_params:
        setattr(self, name, self.user_params[name])
      else:
        logging.warning(
            'Missing optional user param "%s" in configuration, continue.', name
        )

  def register_controller(self, module, required=True, min_number=1):
    """Loads a controller module and returns its loaded devices.

    A Mobly controller module is a Python lib that can be used to control
    a device, service, or equipment. To be Mobly compatible, a controller
    module needs to have the following members:

    .. code-block:: python

      def create(configs):
        [Required] Creates controller objects from configurations.

        Args:
          configs: A list of serialized data like string/dict. Each
            element of the list is a configuration for a controller
            object.

        Returns:
          A list of objects.

      def destroy(objects):
        [Required] Destroys controller objects created by the create
        function. Each controller object shall be properly cleaned up
        and all the resources held should be released, e.g. memory
        allocation, sockets, file handlers etc.

        Args:
          A list of controller objects created by the create function.

      def get_info(objects):
        [Optional] Gets info from the controller objects used in a test
        run. The info will be included in test_summary.yaml under
        the key 'ControllerInfo'. Such information could include unique
        ID, version, or anything that could be useful for describing the
        test bed and debugging.

        Args:
          objects: A list of controller objects created by the create
            function.

        Returns:
          A list of json serializable objects: each represents the
            info of a controller object. The order of the info
            object should follow that of the input objects.

    Registering a controller module declares a test class's dependency the
    controller. If the module config exists and the module matches the
    controller interface, controller objects will be instantiated with
    corresponding configs. The module should be imported first.

    Args:
      module: A module that follows the controller module interface.
      required: A bool. If True, failing to register the specified
        controller module raises exceptions. If False, the objects
        failed to instantiate will be skipped.
      min_number: An integer that is the minimum number of controller
        objects to be created. Default is one, since you should not
        register a controller module without expecting at least one
        object.

    Returns:
      A list of controller objects instantiated from controller_module, or
      None if no config existed for this controller and it was not a
      required controller.

    Raises:
      ControllerError:
        * The controller module has already been registered.
        * The actual number of objects instantiated is less than the
        * `min_number`.
        * `required` is True and no corresponding config can be found.
        * Any other error occurred in the registration process.
    """
    return self._controller_manager.register_controller(
        module, required, min_number
    )

  def _record_controller_info(self):
    # Collect controller information and write to test result.
    for record in self._controller_manager.get_controller_info_records():
      self.results.add_controller_info_record(record)
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.CONTROLLER_INFO
      )

  def _pre_run(self):
    """Proxy function to guarantee the base implementation of `pre_run` is
    called.

    Returns:
      True if setup is successful, False otherwise.
    """
    stage_name = STAGE_NAME_PRE_RUN
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    try:
      with self._log_test_stage(stage_name):
        self.pre_run()
      return True
    except Exception as e:
      logging.exception('%s failed for %s.', stage_name, self.TAG)
      record.test_error(e)
      self.results.add_class_error(record)
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      return False

  def pre_run(self):
    """Preprocesses that need to be done before setup_class.

    This phase is used to do pre-test processes like generating tests.
    This is the only place `self.generate_tests` should be called.

    If this function throws an error, the test class will be marked failure
    and the "Requested" field will be 0 because the number of tests
    requested is unknown at this point.
    """

  def _setup_class(self):
    """Proxy function to guarantee the base implementation of setup_class
    is called.

    Returns:
      If `self.results` is returned instead of None, this means something
      has gone wrong, and the rest of the test class should not execute.
    """
    # Setup for the class.
    class_record = records.TestResultRecord(STAGE_NAME_SETUP_CLASS, self.TAG)
    class_record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        STAGE_NAME_SETUP_CLASS, self.log_path, class_record
    )
    expects.recorder.reset_internal_states(class_record)
    try:
      with self._log_test_stage(STAGE_NAME_SETUP_CLASS):
        self.setup_class()
    except signals.TestAbortSignal:
      # Throw abort signals to outer try block for handling.
      raise
    except Exception as e:
      # Setup class failed for unknown reasons.
      # Fail the class and skip all tests.
      logging.exception('Error in %s#setup_class.', self.TAG)
      class_record.test_error(e)
      self.results.add_class_error(class_record)
      self._exec_procedure_func(self._on_fail, class_record)
      class_record.update_record()
      self.summary_writer.dump(
          class_record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      self._skip_remaining_tests(e)
      return self.results
    if expects.recorder.has_error:
      self._exec_procedure_func(self._on_fail, class_record)
      class_record.test_error()
      class_record.update_record()
      self.summary_writer.dump(
          class_record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      self.results.add_class_error(class_record)
      self._skip_remaining_tests(class_record.termination_signal.exception)
      return self.results

  def setup_class(self):
    """Setup function that will be called before executing any test in the
    class.

    To signal setup failure, use asserts or raise your own exception.

    Errors raised from `setup_class` will trigger `on_fail`.

    Implementation is optional.
    """

  def _teardown_class(self, _do_clean_up=True):
    """Proxy function to guarantee the base implementation of
    teardown_class is called.

    Args:
      _do_clean_up: bool, if True (default), calls _clean_up() after
        teardown_class. Set to False when clean_up will be called separately.
    """
    stage_name = STAGE_NAME_TEARDOWN_CLASS
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    try:
      with self._log_test_stage(stage_name):
        self.teardown_class()
    except signals.TestAbortAll as e:
      setattr(e, 'results', self.results)
      raise
    except Exception as e:
      logging.exception('Error encountered in %s.', stage_name)
      record.test_error(e)
      record.update_record()
      self.results.add_class_error(record)
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
    else:
      if expects.recorder.has_error:
        record.test_error()
        record.update_record()
        self.results.add_class_error(record)
        self.summary_writer.dump(
            record.to_dict(), records.TestSummaryEntryType.RECORD
        )
    finally:
      if _do_clean_up:
        self._clean_up()

  def teardown_class(self):
    """Teardown function that will be called after all the selected tests in
    the test class have been executed.

    Errors raised from `teardown_class` do not trigger `on_fail`.

    Implementation is optional.
    """

  # =========================================================================
  # Grouped execution hooks and synchronization
  # =========================================================================

  def global_setup(self):
    """Setup function called once before any group or test runs.

    Errors raised here record under 'global_setup', skip all tests, and
    still run global_teardown.

    Implementation is optional.
    """

  def global_teardown(self):
    """Teardown function called once after all groups and tests finish.

    Always runs, even if global_setup failed.

    Implementation is optional.
    """

  def group_setup(self, devices):
    """Setup function called once per group before its tests run.

    Args:
      devices: list, the device objects (or raw config entries) for this group.

    Returns:
      False to skip this group's tests; any other value (including None)
      means setup succeeded. Raising an exception also skips the group.

    Implementation is optional.
    """

  def group_teardown(self, devices):
    """Teardown function called once per group after its tests finish.

    Always runs for groups whose group_setup was called, even if tests failed.

    Args:
      devices: list, the device objects (or raw config entries) for this group.

    Implementation is optional.
    """

  @property
  def current_device(self):
    """The device for the current execution context (thread-local).

    Available only in group_setup, group_teardown, and test methods.
    - In group_setup/group_teardown: the first device in the group.
    - In explicit-mode tests: the executing participant's device.
    - In implicit-mode tests: the first device.
    - In no-entries mode: raises AttributeError.

    Raises:
      AttributeError: if called outside the allowed contexts.
    """
    d = getattr(self._thread_local, '_current_device', _UNSET)
    if d is _UNSET:
      raise AttributeError(
          "'current_device' is not available in the current context. "
          'It is only accessible in group_setup, group_teardown, and '
          'test methods when controller configs have entries.'
      )
    return d

  @property
  def current_device_id(self):
    """The device ID for the current execution context (thread-local).

    Available only in group_setup, group_teardown, and test methods.

    Raises:
      AttributeError: if called outside the allowed contexts.
    """
    d = getattr(self._thread_local, '_current_device_id', _UNSET)
    if d is _UNSET:
      raise AttributeError(
          "'current_device_id' is not available in the current context. "
          'It is only accessible in group_setup, group_teardown, and '
          'test methods when controller configs have entries.'
      )
    return d

  def synchronized_step(self, name, timeout=None):
    """Synchronizes all participants in the current group at a named point.

    All participants in the group must call synchronized_step with the same
    name before any of them can proceed past it.

    In group_setup and group_teardown: always a no-op (never blocks).
    In implicit or no-entries mode test methods: always a no-op.
    In explicit mode test methods: blocks until all group participants arrive.

    After all participants arrive, the barrier resets for potential reuse
    with the same name.

    Args:
      name: str, identifier for this synchronization point.
      timeout: float or None, maximum seconds to wait. None means no timeout.
        Must be >= 0; 0 raises TestError immediately.

    Raises:
      ValueError: if timeout < 0.
      signals.TestError: if called outside allowed contexts, if timeout == 0,
        or if a timeout/error occurs while waiting. The error details always
        include the substring 'synchronized_step'.
      RuntimeError: if called outside allowed contexts in some code paths.
    """
    hook_type = getattr(self._thread_local, '_hook_type', None)
    if hook_type not in ('group_setup', 'group_teardown', 'test_method'):
      raise signals.TestError(
          f"synchronized_step '{name}' can only be called from group_setup, "
          f'group_teardown, or test methods. synchronized_step'
      )

    if timeout is not None and timeout < 0:
      raise ValueError(
          f'synchronized_step timeout must be >= 0, got {timeout!r}.'
      )
    if timeout == 0:
      raise signals.TestError(
          f"synchronized_step '{name}' failed: timeout=0 is not allowed. "
          f'synchronized_step'
      )

    # In group_setup/group_teardown: never blocks.
    if hook_type in ('group_setup', 'group_teardown'):
      return

    # In test_method: only block in explicit mode.
    mode = getattr(self._thread_local, '_execution_mode', _MODE_NO_ENTRIES)
    if mode != _MODE_EXPLICIT:
      return

    # Explicit mode: use a threading.Barrier for synchronization.
    group = getattr(self._thread_local, '_current_group', None)
    hook_name = getattr(self._thread_local, '_current_hook_name', None)
    barrier_key = (id(self), group, hook_name, name)
    n = self._group_participant_counts.get(group, 1)

    with self._barriers_lock:
      if barrier_key not in self._barriers:
        self._barriers[barrier_key] = threading.Barrier(n)
      barrier = self._barriers[barrier_key]

    try:
      barrier.wait(timeout=timeout)
    except threading.BrokenBarrierError:
      # Timed out or another thread aborted the barrier; release all waiters.
      try:
        barrier.abort()
      except Exception:
        pass
      with self._barriers_lock:
        if self._barriers.get(barrier_key) is barrier:
          del self._barriers[barrier_key]
      raise signals.TestError(
          f"synchronized_step '{name}' failed: timed out or barrier was "
          f'broken. synchronized_step'
      )
    except Exception as e:
      try:
        barrier.abort()
      except Exception:
        pass
      with self._barriers_lock:
        if self._barriers.get(barrier_key) is barrier:
          del self._barriers[barrier_key]
      raise signals.TestError(
          f"synchronized_step '{name}' failed: {e}. synchronized_step"
      )

  @contextlib.contextmanager
  def synchronized_context(self, name, timeout=None):
    """Context manager that synchronizes participants on entry.

    Calls synchronized_step on entry only. The body of the context runs
    after all participants have reached the sync point.

    Args:
      name: str, identifier for this synchronization point.
      timeout: float or None, maximum seconds to wait. See synchronized_step.

    Raises:
      Same as synchronized_step.
    """
    self.synchronized_step(name, timeout=timeout)
    yield

  def _get_controller_entries(self):
    """Returns a flat list of all config entries from controller_configs.

    Entries come from all values in controller_configs (each value is a list).
    This provides the participant list for grouped execution.

    Returns:
      list, all config entries across all registered controller configs.
    """
    entries = []
    for config_list in self.controller_configs.values():
      if isinstance(config_list, (list, tuple)):
        entries.extend(config_list)
    return entries

  def _detect_execution_mode(self, entries):
    """Detects the execution mode based on config entries.

    Grouped execution is only activated when entries contain participant-
    specific keys ('group' or 'id'). Entries without these keys (e.g.,
    standard device configs) use the legacy no-entries flow for backward
    compatibility.

    Args:
      entries: list, the flat list of config entries.

    Returns:
      One of _MODE_NO_ENTRIES, _MODE_IMPLICIT, or _MODE_EXPLICIT.
    """
    if not entries:
      return _MODE_NO_ENTRIES
    # Check for explicit mode: any dict has 'group' key.
    for entry in entries:
      if isinstance(entry, dict) and 'group' in entry:
        return _MODE_EXPLICIT
    # Check for implicit mode: any entry has 'id' key, or any entry is
    # a non-dict value (plain string/int treated as participant ID).
    for entry in entries:
      if not isinstance(entry, dict):
        return _MODE_IMPLICIT
      if 'id' in entry:
        return _MODE_IMPLICIT
    # All entries are dicts with neither 'group' nor 'id': treat as legacy.
    return _MODE_NO_ENTRIES

  def _build_participants(self, entries):
    """Builds participant info list from config entries.

    Args:
      entries: list, the flat list of config entries.

    Returns:
      list of dicts, each with keys: 'group', 'id', 'entry'.
    """
    participants = []
    for entry in entries:
      if isinstance(entry, dict):
        group = entry.get('group', 'default')
        pid = entry.get('id', None)
      else:
        group = 'default'
        pid = None
      participants.append({'group': group, 'id': pid, 'entry': entry})
    return participants

  def _assign_devices(self, participants):
    """Assigns device objects to participants if possible, else raw entries.

    If the total number of registered controller objects matches the number
    of entries, pairs them 1:1 (objects as devices). Otherwise uses raw
    config entries.

    Args:
      participants: list of participant dicts from _build_participants.

    Returns:
      list, device objects or raw entries, one per participant.
    """
    all_objects = []
    for objs in self._controller_manager._controller_objects.values():
      all_objects.extend(objs)

    if len(all_objects) == len(participants):
      return list(all_objects)
    return [p['entry'] for p in participants]

  def _global_setup(self):
    """Internal proxy for global_setup. Records errors under 'global_setup'.

    Returns:
      self.results if global_setup failed (signals skip); None on success.
    """
    stage_name = STAGE_NAME_GLOBAL_SETUP
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    try:
      with self._log_test_stage(stage_name):
        self.global_setup()
    except signals.TestAbortSignal:
      raise
    except Exception as e:
      logging.exception('Error in %s#global_setup.', self.TAG)
      record.test_error(e)
      self.results.add_class_error(record)
      self._exec_procedure_func(self._on_fail, record)
      record.update_record()
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      self._skip_remaining_tests(e)
      return self.results
    if expects.recorder.has_error:
      self._exec_procedure_func(self._on_fail, record)
      record.test_error()
      record.update_record()
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      self.results.add_class_error(record)
      self._skip_remaining_tests(record.termination_signal.exception)
      return self.results
    return None  # Success

  def _global_teardown(self):
    """Internal proxy for global_teardown. Always calls _clean_up afterward."""
    stage_name = STAGE_NAME_GLOBAL_TEARDOWN
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    try:
      with self._log_test_stage(stage_name):
        self.global_teardown()
    except signals.TestAbortAll as e:
      setattr(e, 'results', self.results)
      raise
    except Exception as e:
      logging.exception('Error encountered in %s.', stage_name)
      record.test_error(e)
      record.update_record()
      self.results.add_class_error(record)
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
    else:
      if expects.recorder.has_error:
        record.test_error()
        record.update_record()
        self.results.add_class_error(record)
        self.summary_writer.dump(
            record.to_dict(), records.TestSummaryEntryType.RECORD
        )
    finally:
      self._clean_up()

  def _run_group_setup_phase(self, devices, group_name):
    """Runs group_setup for a group.

    Args:
      devices: list, the devices for this group.
      group_name: str, the group identifier.

    Returns:
      True if setup succeeded; False if it failed or returned False.
    """
    stage_name = STAGE_NAME_GROUP_SETUP
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    result = None
    try:
      with self._log_test_stage(stage_name):
        result = self.group_setup(devices)
    except signals.TestAbortSignal:
      raise
    except Exception as e:
      logging.exception(
          'Error in %s#group_setup for group %r.', self.TAG, group_name
      )
      record.test_error(e)
      self.results.add_class_error(record)
      record.update_record()
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      return False
    if expects.recorder.has_error:
      record.test_error()
      record.update_record()
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
      self.results.add_class_error(record)
      return False
    if result is False:
      return False
    return True

  def _run_group_teardown_phase(self, devices, group_name):
    """Runs group_teardown for a group. Always runs, even if setup/tests fail.

    Args:
      devices: list, the devices for this group.
      group_name: str, the group identifier.
    """
    stage_name = STAGE_NAME_GROUP_TEARDOWN
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    try:
      with self._log_test_stage(stage_name):
        self.group_teardown(devices)
    except signals.TestAbortAll as e:
      setattr(e, 'results', self.results)
      raise
    except Exception as e:
      logging.exception(
          'Error in %s#group_teardown for group %r.', self.TAG, group_name
      )
      record.test_error(e)
      record.update_record()
      self.results.add_class_error(record)
      self.summary_writer.dump(
          record.to_dict(), records.TestSummaryEntryType.RECORD
      )
    else:
      if expects.recorder.has_error:
        record.test_error()
        record.update_record()
        self.results.add_class_error(record)
        self.summary_writer.dump(
            record.to_dict(), records.TestSummaryEntryType.RECORD
        )

  def _set_group_context(self, device, device_id, group_name, hook_type,
                         execution_mode):
    """Sets up thread-local context for a group phase or test method.

    Args:
      device: the current device (or _UNSET to clear).
      device_id: the current device ID (or _UNSET to clear).
      group_name: str or None, the current group name.
      hook_type: str, one of 'group_setup', 'group_teardown', 'test_method',
        or None to clear.
      execution_mode: str, the execution mode constant.
    """
    self._thread_local._current_device = device
    self._thread_local._current_device_id = device_id
    self._thread_local._current_group = group_name
    self._thread_local._hook_type = hook_type
    self._thread_local._execution_mode = execution_mode

  def _clear_group_context(self):
    """Clears group-specific thread-local context."""
    self._thread_local._current_device = _UNSET
    self._thread_local._current_device_id = _UNSET
    self._thread_local._current_group = None
    self._thread_local._hook_type = None
    self._thread_local._execution_mode = _MODE_NO_ENTRIES

  def _run_implicit_mode(self, tests, participants, devices):
    """Runs tests in implicit mode (one default group, all devices).

    Args:
      tests: list of (test_name, test_method) tuples.
      participants: list of participant dicts from _build_participants.
      devices: list of devices/entries assigned to participants.
    """
    group_name = 'default'
    first_device = devices[0] if devices else _UNSET
    first_id = participants[0]['id'] if participants else _UNSET

    # Set context for group_setup.
    self._set_group_context(
        device=first_device,
        device_id=first_id,
        group_name=group_name,
        hook_type='group_setup',
        execution_mode=_MODE_IMPLICIT,
    )
    group_ok = self._run_group_setup_phase(devices, group_name)

    try:
      if group_ok:
        # Set context for test methods.
        self._set_group_context(
            device=first_device,
            device_id=first_id,
            group_name=group_name,
            hook_type='test_method',
            execution_mode=_MODE_IMPLICIT,
        )
        for test_name, test_method in tests:
          self._thread_local._current_hook_name = test_name
          max_consecutive_error = getattr(
              test_method, ATTR_MAX_CONSEC_ERROR, 0
          )
          repeat_count = getattr(test_method, ATTR_REPEAT_CNT, 0)
          max_retry_count = getattr(test_method, ATTR_MAX_RETRY_CNT, 0)
          if max_retry_count:
            self._exec_one_test_with_retry(
                test_name, test_method, max_retry_count
            )
          elif repeat_count:
            self._exec_one_test_with_repeat(
                test_name, test_method, repeat_count, max_consecutive_error
            )
          else:
            self.exec_one_test(test_name, test_method)
    finally:
      # group_teardown always runs.
      self._set_group_context(
          device=first_device,
          device_id=first_id,
          group_name=group_name,
          hook_type='group_teardown',
          execution_mode=_MODE_IMPLICIT,
      )
      self._run_group_teardown_phase(devices, group_name)
      self._clear_group_context()

  def _run_participant_explicit(self, tests, participant, group_name):
    """Runs all tests for one participant in explicit mode (worker thread).

    Args:
      tests: list of (test_name, test_method) tuples.
      participant: dict with keys 'device' and 'id'.
      group_name: str, the group this participant belongs to.
    """
    device = participant['device']
    device_id = participant['id']
    self._set_group_context(
        device=device,
        device_id=device_id,
        group_name=group_name,
        hook_type='test_method',
        execution_mode=_MODE_EXPLICIT,
    )
    for test_name, test_method in tests:
      self._thread_local._current_hook_name = test_name
      max_consecutive_error = getattr(test_method, ATTR_MAX_CONSEC_ERROR, 0)
      repeat_count = getattr(test_method, ATTR_REPEAT_CNT, 0)
      max_retry_count = getattr(test_method, ATTR_MAX_RETRY_CNT, 0)
      if max_retry_count:
        self._exec_one_test_with_retry(
            test_name, test_method, max_retry_count
        )
      elif repeat_count:
        self._exec_one_test_with_repeat(
            test_name, test_method, repeat_count, max_consecutive_error
        )
      else:
        self.exec_one_test(test_name, test_method)

  def _run_explicit_mode(self, tests, participants, devices):
    """Runs tests in explicit mode (grouped by 'group' key, concurrent).

    Args:
      tests: list of (test_name, test_method) tuples.
      participants: list of participant dicts from _build_participants.
      devices: list of devices/entries assigned to participants.
    """
    # Build group -> [{device, id}] mapping preserving order.
    groups = {}
    for i, p in enumerate(participants):
      g = p['group']
      if g not in groups:
        groups[g] = []
      groups[g].append({'device': devices[i], 'id': p['id']})

    # Store participant counts for barrier sizing.
    for g, gps in groups.items():
      self._group_participant_counts[g] = len(gps)

    abort_all_exc = None

    for group_name, group_participants in groups.items():
      if abort_all_exc is not None:
        break
      group_devices = [gp['device'] for gp in group_participants]
      first_device = group_devices[0]
      first_id = group_participants[0]['id']

      # group_setup runs in the main thread.
      self._set_group_context(
          device=first_device,
          device_id=first_id,
          group_name=group_name,
          hook_type='group_setup',
          execution_mode=_MODE_EXPLICIT,
      )
      group_ok = self._run_group_setup_phase(group_devices, group_name)

      try:
        if group_ok:
          # Run all participants' tests concurrently.
          with concurrent.futures.ThreadPoolExecutor(
              max_workers=len(group_participants)
          ) as executor:
            futures = {
                executor.submit(
                    self._run_participant_explicit,
                    tests,
                    gp,
                    group_name,
                ): gp
                for gp in group_participants
            }
            for future in concurrent.futures.as_completed(futures):
              try:
                future.result()
              except signals.TestAbortAll as e:
                abort_all_exc = e
              except signals.TestAbortClass:
                pass  # Participant already handled test recording
              except Exception:
                logging.exception(
                    'Unexpected error in participant test run for group %r.',
                    group_name,
                )
      finally:
        # group_teardown always runs, in the main thread.
        self._set_group_context(
            device=first_device,
            device_id=first_id,
            group_name=group_name,
            hook_type='group_teardown',
            execution_mode=_MODE_EXPLICIT,
        )
        self._run_group_teardown_phase(group_devices, group_name)
        self._clear_group_context()

    if abort_all_exc is not None:
      raise abort_all_exc

  @contextlib.contextmanager
  def _log_test_stage(self, stage_name):
    """Logs the begin and end of a test stage.

    This context adds two log lines meant for clarifying the boundary of
    each execution stage in Mobly log.

    Args:
      stage_name: string, name of the stage to log.
    """
    parent_token = self.current_test_info.name
    # If the name of the stage is the same as the test name, in which case
    # the stage is class-level instead of test-level, use the class's
    # reference tag as the parent token instead.
    if parent_token == stage_name:
      parent_token = self.TAG
    logging.debug(
        TEST_STAGE_BEGIN_LOG_TEMPLATE.format(
            parent_token=parent_token, child_token=stage_name
        )
    )
    try:
      yield
    finally:
      logging.debug(
          TEST_STAGE_END_LOG_TEMPLATE.format(
              parent_token=parent_token, child_token=stage_name
          )
      )

  def _setup_test(self, test_name):
    """Proxy function to guarantee the base implementation of setup_test is
    called.
    """
    with self._log_test_stage(STAGE_NAME_SETUP_TEST):
      self.setup_test()

  def setup_test(self):
    """Setup function that will be called every time before executing each
    test method in the test class.

    To signal setup failure, use asserts or raise your own exception.

    Implementation is optional.
    """

  def _teardown_test(self, test_name):
    """Proxy function to guarantee the base implementation of teardown_test
    is called.
    """
    with self._log_test_stage(STAGE_NAME_TEARDOWN_TEST):
      self.teardown_test()

  def teardown_test(self):
    """Teardown function that will be called every time a test method has
    been executed.

    Implementation is optional.
    """

  def _on_fail(self, record):
    """Proxy function to guarantee the base implementation of on_fail is
    called.

    Args:
      record: records.TestResultRecord, a copy of the test record for
          this test, containing all information of the test execution
          including exception objects.
    """
    self.on_fail(record)

  def on_fail(self, record):
    """A function that is executed upon a test failure.

    User implementation is optional.

    Args:
      record: records.TestResultRecord, a copy of the test record for
        this test, containing all information of the test execution
        including exception objects.
    """

  def _on_pass(self, record):
    """Proxy function to guarantee the base implementation of on_pass is
    called.

    Args:
      record: records.TestResultRecord, a copy of the test record for
        this test, containing all information of the test execution
        including exception objects.
    """
    msg = record.details
    if msg:
      logging.info(msg)
    self.on_pass(record)

  def on_pass(self, record):
    """A function that is executed upon a test passing.

    Implementation is optional.

    Args:
      record: records.TestResultRecord, a copy of the test record for
        this test, containing all information of the test execution
        including exception objects.
    """

  def _on_skip(self, record):
    """Proxy function to guarantee the base implementation of on_skip is
    called.

    Args:
      record: records.TestResultRecord, a copy of the test record for
        this test, containing all information of the test execution
        including exception objects.
    """
    logging.info('Reason to skip: %s', record.details)
    logging.info(RESULT_LINE_TEMPLATE, record.test_name, record.result)
    self.on_skip(record)

  def on_skip(self, record):
    """A function that is executed upon a test being skipped.

    Implementation is optional.

    Args:
      record: records.TestResultRecord, a copy of the test record for
        this test, containing all information of the test execution
        including exception objects.
    """

  def _exec_procedure_func(self, func, tr_record):
    """Executes a procedure function like on_pass, on_fail etc.

    This function will alter the 'Result' of the test's record if
    exceptions happened when executing the procedure function, but
    prevents procedure functions from altering test records themselves
    by only passing in a copy.

    This will let signals.TestAbortAll through so abort_all works in all
    procedure functions.

    Args:
      func: The procedure function to be executed.
      tr_record: The TestResultRecord object associated with the test
        executed.
    """
    func_name = func.__name__
    procedure_name = func_name[1:] if func_name[0] == '_' else func_name
    with self._log_test_stage(procedure_name):
      try:
        # Pass a copy of the record instead of the actual object so that it
        # will not be modified.
        func(copy.deepcopy(tr_record))
      except signals.TestAbortSignal:
        raise
      except Exception as e:
        logging.exception(
            'Exception happened when executing %s for %s.',
            procedure_name,
            self.current_test_info.name,
        )
        tr_record.add_error(procedure_name, e)

  def record_data(self, content):
    """Record an entry in test summary file.

    Sometimes additional data need to be recorded in summary file for
    debugging or post-test analysis.

    Each call adds a new entry to the summary file, with no guarantee of
    its position among the summary file entries.

    The content should be a dict. If absent, timestamp field is added for
    ease of parsing later.

    Args:
      content: dict, the data to add to summary file.
    """
    if 'timestamp' not in content:
      content = content.copy()
      content['timestamp'] = utils.get_current_epoch_time()
    self.summary_writer.dump(content, records.TestSummaryEntryType.USER_DATA)

  def _exec_one_test_with_retry(self, test_name, test_method, max_count):
    """Executes one test and retry the test if needed.

    Repeatedly execute a test case until it passes or the maximum count of
    iteration has been reached.

    Args:
      test_name: string, Name of the test.
      test_method: function, The test method to execute.
      max_count: int, the maximum number of iterations to execute the test for.
    """

    def should_retry(record):
      return record.result in [
          records.TestResultEnums.TEST_RESULT_FAIL,
          records.TestResultEnums.TEST_RESULT_ERROR,
      ]

    previous_record = self.exec_one_test(test_name, test_method)

    if not should_retry(previous_record):
      return

    for i in range(max_count - 1):
      retry_name = f'{test_name}_retry_{i+1}'
      new_record = records.TestResultRecord(retry_name, self.TAG)
      new_record.retry_parent = previous_record
      new_record.parent = (previous_record, records.TestParentType.RETRY)
      previous_record = self.exec_one_test(retry_name, test_method, new_record)
      if not should_retry(previous_record):
        break

  def _exec_one_test_with_repeat(
      self, test_name, test_method, repeat_count, max_consecutive_error
  ):
    """Repeatedly execute a test case.

    This method performs the action defined by the `repeat` decorator.

    If the number of consecutive failures reach the threshold set by
    `max_consecutive_error`, the remaining iterations will be abandoned.

    Args:
      test_name: string, Name of the test.
      test_method: function, The test method to execute.
      repeat_count: int, the number of times to repeat the test case.
      max_consecutive_error: int, the maximum number of consecutive iterations
        allowed to fail before abandoning the remaining iterations.
    """

    consecutive_error_count = 0

    # If max_consecutive_error is not set by user, it is considered the same as
    # the repeat_count.
    if max_consecutive_error == 0:
      max_consecutive_error = repeat_count

    previous_record = None
    for i in range(repeat_count):
      new_test_name = f'{test_name}_{i}'
      new_record = records.TestResultRecord(new_test_name, self.TAG)
      if i > 0:
        new_record.parent = (previous_record, records.TestParentType.REPEAT)
      previous_record = self.exec_one_test(
          new_test_name, test_method, new_record
      )
      if previous_record.result in [
          records.TestResultEnums.TEST_RESULT_FAIL,
          records.TestResultEnums.TEST_RESULT_ERROR,
      ]:
        consecutive_error_count += 1
      else:
        consecutive_error_count = 0

      if consecutive_error_count == max_consecutive_error:
        logging.error(
            'Repeated test case "%s" has consecutively failed %d iterations, '
            'aborting the remaining %d iterations.',
            test_name,
            consecutive_error_count,
            repeat_count - 1 - i,
        )
        return

  def exec_one_test(self, test_name, test_method, record=None):
    """Executes one test and update test results.

    Executes setup_test, the test method, and teardown_test; then creates a
    records.TestResultRecord object with the execution information and adds
    the record to the test class's test results.

    Args:
      test_name: string, Name of the test.
      test_method: function, The test method to execute.
      record: records.TestResultRecord, optional arg for injecting a record
        object to use for this test execution. If not set, a new one is created
        created. This is meant for passing information between consecutive test
        case execution for retry purposes. Do NOT abuse this for "magical"
        features.

    Returns:
      TestResultRecord, the test result record object of the test execution.
      This object is strictly for read-only purposes. Modifying this record
      will not change what is reported in the test run's summary yaml file.
    """
    tr_record = record or records.TestResultRecord(test_name, self.TAG)
    tr_record.uid = getattr(test_method, 'uid', None)
    tr_record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        test_name, self.log_path, tr_record
    )
    expects.recorder.reset_internal_states(tr_record)
    logging.info('%s %s', TEST_CASE_TOKEN, test_name)
    # Did teardown_test throw an error.
    teardown_test_failed = False
    try:
      try:
        try:
          self._setup_test(test_name)
        except signals.TestFailure as e:
          _, _, traceback = sys.exc_info()
          raise signals.TestError(e.details, e.extras).with_traceback(traceback)
        test_method()
      except (signals.TestPass, signals.TestAbortSignal, signals.TestSkip):
        raise
      except Exception:
        logging.exception(
            'Exception occurred in %s.', self.current_test_info.name
        )
        raise
      finally:
        before_count = expects.recorder.error_count
        try:
          self._teardown_test(test_name)
        except signals.TestAbortSignal:
          raise
        except Exception as e:
          logging.exception(
              'Exception occurred in %s of %s.',
              STAGE_NAME_TEARDOWN_TEST,
              self.current_test_info.name,
          )
          tr_record.test_error()
          tr_record.add_error(STAGE_NAME_TEARDOWN_TEST, e)
          teardown_test_failed = True
        else:
          # Check if anything failed by `expects`.
          if before_count < expects.recorder.error_count:
            tr_record.test_error()
            teardown_test_failed = True
    except (signals.TestFailure, AssertionError) as e:
      tr_record.test_fail(e)
    except signals.TestSkip as e:
      # Test skipped.
      tr_record.test_skip(e)
    except signals.TestAbortSignal as e:
      # Abort signals, pass along.
      tr_record.test_fail(e)
      raise
    except signals.TestPass as e:
      # Explicit test pass.
      tr_record.test_pass(e)
    except Exception as e:
      # Exception happened during test.
      tr_record.test_error(e)
    else:
      # No exception is thrown from test and teardown, if `expects` has
      # error, the test should fail with the first error in `expects`.
      if expects.recorder.has_error and not teardown_test_failed:
        tr_record.test_fail()
      # Otherwise the test passed.
      elif not teardown_test_failed:
        tr_record.test_pass()
    finally:
      tr_record.update_record()
      try:
        if tr_record.result in (
            records.TestResultEnums.TEST_RESULT_ERROR,
            records.TestResultEnums.TEST_RESULT_FAIL,
        ):
          self._exec_procedure_func(self._on_fail, tr_record)
        elif tr_record.result == records.TestResultEnums.TEST_RESULT_PASS:
          self._exec_procedure_func(self._on_pass, tr_record)
        elif tr_record.result == records.TestResultEnums.TEST_RESULT_SKIP:
          self._exec_procedure_func(self._on_skip, tr_record)
      finally:
        logging.info(
            RESULT_LINE_TEMPLATE, tr_record.test_name, tr_record.result
        )
        self.results.add_record(tr_record)
        self.summary_writer.dump(
            tr_record.to_dict(), records.TestSummaryEntryType.RECORD
        )
        self.current_test_info = None
    return tr_record

  def _assert_function_names_in_stack(self, expected_func_names):
    """Asserts that the current stack contains any of the given function names."""
    current_frame = inspect.currentframe()
    caller_frames = inspect.getouterframes(current_frame, 2)
    for caller_frame in caller_frames[2:]:
      if caller_frame[3] in expected_func_names:
        return
    raise Error(
        f"'{caller_frames[1][3]}' cannot be called outside of the "
        f'following functions: {expected_func_names}.'
    )

  def generate_tests(self, test_logic, name_func, arg_sets, uid_func=None):
    """Generates tests in the test class.

    This function has to be called inside a test class's `self.pre_run`.

    Generated tests are not written down as methods, but as a list of
    parameter sets. This way we reduce code repetition and improve test
    scalability.

    Users can provide an optional function to specify the UID of each test.
    Not all generated tests are required to have UID.

    Args:
      test_logic: function, the common logic shared by all the generated
        tests.
      name_func: function, generate a test name according to a set of
        test arguments. This function should take the same arguments as
        the test logic function.
      arg_sets: a list of tuples, each tuple is a set of arguments to be
        passed to the test logic function and name function.
      uid_func: function, an optional function that takes the same
        arguments as the test logic function and returns a string that
        is the corresponding UID.
    """
    self._assert_function_names_in_stack([STAGE_NAME_PRE_RUN])
    root_msg = 'During test generation of "%s":' % test_logic.__name__
    for args in arg_sets:
      test_name = name_func(*args)
      if test_name in self.get_existing_test_names():
        raise Error(
            '%s Test name "%s" already exists, cannot be duplicated!'
            % (root_msg, test_name)
        )
      test_func = functools.partial(test_logic, *args)
      # If the `test_logic` method is decorated by `retry` or `repeat`
      # decorators, copy the attributes added by the decorators to the
      # generated test methods as well, so the generated test methods
      # also have the retry/repeat behavior.
      for attr_name in (
          ATTR_MAX_RETRY_CNT,
          ATTR_MAX_CONSEC_ERROR,
          ATTR_REPEAT_CNT,
      ):
        attr = getattr(test_logic, attr_name, None)
        if attr is not None:
          setattr(test_func, attr_name, attr)
      if uid_func is not None:
        uid = uid_func(*args)
        if uid is None:
          logging.warning('%s UID for arg set %s is None.', root_msg, args)
        else:
          setattr(test_func, 'uid', uid)
      self._generated_test_table[test_name] = test_func

  def _safe_exec_func(self, func, *args):
    """Executes a function with exception safeguard.

    This will let signals.TestAbortAll through so abort_all works in all
    procedure functions.

    Args:
      func: Function to be executed.
      args: Arguments to be passed to the function.

    Returns:
      Whatever the function returns.
    """
    try:
      return func(*args)
    except signals.TestAbortAll:
      raise
    except Exception:
      logging.exception(
          'Exception happened when executing %s in %s.', func.__name__, self.TAG
      )

  def get_existing_test_names(self):
    """Gets the names of existing tests in the class.

    A method in the class is considered a test if its name starts with
    'test_*'.

    Note this only gets the names of tests that already exist. If
    `generate_tests` has not happened when this was called, the
    generated tests won't be listed.

    Returns:
      A list of strings, each is a test method name.
    """
    test_names = []
    for name, _ in inspect.getmembers(type(self), callable):
      if name.startswith('test_'):
        test_names.append(name)
    return test_names + list(self._generated_test_table.keys())

  def _get_test_methods(self, test_names):
    """Resolves test method names to bound test methods.

    Args:
      test_names: A list of strings, each string is a test method name or a
        regex for matching test names.

    Returns:
      A list of tuples of (string, function). String is the test method
      name, function is the actual python method implementing its logic.

    Raises:
      Error: The test name does not follow naming convention 'test_*'.
        This can only be caused by user input.
    """
    test_methods = []
    # Process the test name selector one by one.
    for test_name in test_names:
      if test_name.startswith(TEST_SELECTOR_REGEX_PREFIX):
        # process the selector as a regex.
        regex_matching_methods = self._get_regex_matching_test_methods(
            test_name.removeprefix(TEST_SELECTOR_REGEX_PREFIX)
        )
        test_methods += regex_matching_methods
        continue
      # process the selector as a regular test name string.
      self._assert_valid_test_name(test_name)
      if test_name not in self.get_existing_test_names():
        raise Error(f'{self.TAG} does not have test method {test_name}.')
      if hasattr(self, test_name):
        test_method = getattr(self, test_name)
      elif test_name in self._generated_test_table:
        test_method = self._generated_test_table[test_name]
      test_methods.append((test_name, test_method))
    return test_methods

  def _get_regex_matching_test_methods(self, test_name_regex):
    matching_name_tuples = []
    for name, method in inspect.getmembers(self, callable):
      if (
          name.startswith('test_')
          and re.fullmatch(test_name_regex, name) is not None
      ):
        matching_name_tuples.append((name, method))
    for name, method in self._generated_test_table.items():
      if re.fullmatch(test_name_regex, name) is not None:
        self._assert_valid_test_name(name)
        matching_name_tuples.append((name, method))
    if not matching_name_tuples:
      raise Error(
          f'{test_name_regex} does not match with any valid test case '
          f'in {self.TAG}, abort!'
      )
    return matching_name_tuples

  def _assert_valid_test_name(self, test_name):
    if not test_name.startswith('test_'):
      raise Error(
          'Test method name %s does not follow naming '
          'convention test_*, abort.' % test_name
      )

  def _skip_remaining_tests(self, exception):
    """Marks any requested test that has not been executed in a class as
    skipped.

    This is useful for handling abort class signal.

    Args:
      exception: The exception object that was thrown to trigger the
        skip.
    """
    for test_name in self.results.requested:
      if not self.results.is_test_executed(test_name):
        test_record = records.TestResultRecord(test_name, self.TAG)
        test_record.test_skip(exception)
        self.results.add_record(test_record)
        self.summary_writer.dump(
            test_record.to_dict(), records.TestSummaryEntryType.RECORD
        )

  def run(self, test_names=None):
    """Runs tests within a test class.

    One of these test method lists will be executed, shown here in priority
    order:

    1. The test_names list, which is passed from cmd line. Invalid names
       are guarded by cmd line arg parsing.
    2. The self.tests list defined in test class. Invalid names are
       ignored.
    3. All function that matches test method naming convention in the test
       class.

    When controller_configs has entries, grouped execution is used:
    - Implicit mode: one default group, group_setup/teardown called once.
    - Explicit mode: multiple groups, tests run concurrently per participant.

    Args:
      test_names: A list of string that are test method names requested in
        cmd line.

    Returns:
      The test results object of this class.
    """
    logging.log_path = self.log_path
    # Executes pre-setup procedures, like generating test methods.
    if not self._pre_run():
      return self.results
    logging.info('==========> %s <==========', self.TAG)
    # Devise the actual test methods to run in the test class.
    if not test_names:
      if self.tests:
        # Specified by run list in class.
        test_names = list(self.tests)
      else:
        # No test method specified by user, execute all in test class.
        test_names = self.get_existing_test_names()
    self.results.requested = test_names
    self.summary_writer.dump(
        self.results.requested_test_names_dict(),
        records.TestSummaryEntryType.TEST_NAME_LIST,
    )
    tests = self._get_test_methods(test_names)

    # Determine execution mode from controller configs.
    entries = self._get_controller_entries()
    mode = self._detect_execution_mode(entries)

    try:
      # global_setup always runs first.
      global_setup_result = self._global_setup()
      if global_setup_result:
        return global_setup_result

      if mode == _MODE_NO_ENTRIES:
        # Original flow: setup_class -> tests -> teardown_class.
        setup_class_result = self._setup_class()
        if setup_class_result:
          return setup_class_result
        # Run tests in order.
        for test_name, test_method in tests:
          max_consecutive_error = getattr(
              test_method, ATTR_MAX_CONSEC_ERROR, 0
          )
          repeat_count = getattr(test_method, ATTR_REPEAT_CNT, 0)
          max_retry_count = getattr(test_method, ATTR_MAX_RETRY_CNT, 0)
          if max_retry_count:
            self._exec_one_test_with_retry(
                test_name, test_method, max_retry_count
            )
          elif repeat_count:
            self._exec_one_test_with_repeat(
                test_name, test_method, repeat_count, max_consecutive_error
            )
          else:
            self.exec_one_test(test_name, test_method)
      else:
        # Grouped execution mode.
        participants = self._build_participants(entries)
        devices = self._assign_devices(participants)
        if mode == _MODE_IMPLICIT:
          self._run_implicit_mode(tests, participants, devices)
        else:  # _MODE_EXPLICIT
          self._run_explicit_mode(tests, participants, devices)

      return self.results
    except signals.TestAbortClass as e:
      e.details = 'Test class aborted due to: %s' % e.details
      self._skip_remaining_tests(e)
      return self.results
    except signals.TestAbortAll as e:
      e.details = 'All remaining tests aborted due to: %s' % e.details
      self._skip_remaining_tests(e)
      # Piggy-back test results on this exception object so we don't lose
      # results from this test class.
      setattr(e, 'results', self.results)
      raise e
    finally:
      # Ensure global_teardown (and _clean_up) always runs.
      # In no-entries mode: also run teardown_class first.
      # If teardown_class raises, store the exception and re-raise after
      # global_teardown finishes.
      _teardown_exc = None
      if mode == _MODE_NO_ENTRIES:
        try:
          # _do_clean_up=False: _clean_up will be called by _global_teardown.
          self._teardown_class(_do_clean_up=False)
        except BaseException as _exc:
          _teardown_exc = _exc
      # global_teardown always runs last and calls _clean_up.
      self._global_teardown()
      logging.info(
          'Summary for test class %s: %s', self.TAG, self.results.summary_str()
      )
      if _teardown_exc is not None:
        raise _teardown_exc

  def _clean_up(self):
    """The final stage of a test class execution."""
    stage_name = STAGE_NAME_CLEAN_UP
    record = records.TestResultRecord(stage_name, self.TAG)
    record.test_begin()
    self.current_test_info = runtime_test_info.RuntimeTestInfo(
        stage_name, self.log_path, record
    )
    expects.recorder.reset_internal_states(record)
    with self._log_test_stage(stage_name):
      # Write controller info and summary to summary file.
      self._record_controller_info()
      self._controller_manager.unregister_controllers()
      if expects.recorder.has_error:
        record.test_error()
        record.update_record()
        self.results.add_class_error(record)
        self.summary_writer.dump(
            record.to_dict(), records.TestSummaryEntryType.RECORD
        )
