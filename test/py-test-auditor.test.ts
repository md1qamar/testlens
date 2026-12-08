import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPythonTestFile } from '../src/py-test-auditor.js';

test('audits pytest test quality rules and skips string/comment false positives', () => {
  const py = `
import time
import pytest
from app.calc import divide

"""
def test_fake_inside_docstring():
    pass
"""

def test_no_assertions():
    # assert True in comment should be ignored
    res = divide(10, 2)
    _ = res

def test_tautology_and_try_except():
    assert True
    try:
        divide(1, 0)
    except ZeroDivisionError:
        assert 1 == 1

@pytest.mark.skip(reason="flaky")
def test_skipped_flaky():
    time.sleep(0.5)
    assert divide(4, 2) == 2

def test_strong_with_raises():
    assert divide(9, 3) == 3
    with pytest.raises(ZeroDivisionError):
        divide(1, 0)
`;

  const res = auditPythonTestFile('tests/test_calc.py', py);
  assert.strictEqual(res.testCases.length, 4);
  const rules = res.findings.map((f) => f.ruleId);
  assert.ok(rules.includes('TL-NOASSERT-001'));
  assert.ok(rules.includes('TL-TAUT-001'));
  assert.ok(rules.includes('TL-CATCH-001'));
  assert.ok(rules.includes('TL-SKIP-001'));
  assert.ok(rules.includes('TL-FLAKY-001'));
  assert.strictEqual(res.hasNegativeAssertions, true);

  const strongCase = res.testCases.find((t) => t.name === 'test_strong_with_raises');
  assert.ok(strongCase);
  assert.strictEqual(strongCase.strongAssertions, 2);
  assert.strictEqual(strongCase.findingsCount, 0);
});

test('audits Python unittest mock-only and weak assertions', () => {
  const py = `
import unittest
from unittest.mock import MagicMock

class TestClient(unittest.TestCase):
    def test_mock_calls_only(self):
        client = MagicMock()
        client.send("hi")
        client.send.assert_called_once_with("hi")

    def test_weak_is_not_none(self):
        val = {"ok": True}
        assert val is not None

    def test_strong_equal(self):
        self.assertEqual(2 + 2, 4)
`;
  const res = auditPythonTestFile('tests/test_client.py', py);
  assert.strictEqual(res.testCases.length, 3);
  assert.strictEqual(res.findings.filter((f) => f.ruleId === 'TL-MOCK-001').length, 1);
  assert.strictEqual(res.findings.filter((f) => f.ruleId === 'TL-WEAK-001').length, 1);
  const strong = res.testCases.find((t) => t.name === 'test_strong_equal');
  assert.ok(strong);
  assert.strictEqual(strong.strongAssertions, 1);
  assert.strictEqual(strong.findingsCount, 0);
});
