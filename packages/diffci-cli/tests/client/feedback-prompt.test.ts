import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatFeedbackPrompt, formatStarPrompt, markFeedbackPromptShown, markStarPromptShown, shouldShowFeedbackPrompt, shouldShowStarPrompt } from "../../src/client/feedback-prompt.js";

test("feedback prompt is interactive-only, suppressible and at most weekly", () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-feedback-"));
  const env = { DIFFCI_TELEMETRY_HOME: home };
  const now = Date.UTC(2026, 9, 28);
  try {
    assert.equal(shouldShowFeedbackPrompt({}, env, true, now), true);
    assert.equal(shouldShowFeedbackPrompt({ "no-send": true }, env, true, now), true);
    assert.equal(shouldShowFeedbackPrompt({}, env, false, now), false);
    assert.equal(shouldShowFeedbackPrompt({ json: true }, env, true, now), false);
    assert.equal(shouldShowFeedbackPrompt({ quiet: true }, env, true, now), false);
    assert.equal(shouldShowFeedbackPrompt({}, { ...env, CI: "true" }, true, now), false);
    assert.equal(shouldShowFeedbackPrompt({}, { ...env, DIFFCI_MCP: "1" }, true, now), false);
    assert.equal(shouldShowFeedbackPrompt({}, { ...env, DIFFCI_NO_FEEDBACK_PROMPT: "1" }, true, now), false);
    markFeedbackPromptShown(env, now);
    assert.equal(shouldShowFeedbackPrompt({}, env, true, now + 6 * 24 * 3600 * 1000), false);
    assert.equal(shouldShowFeedbackPrompt({}, env, true, now + 8 * 24 * 3600 * 1000), true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("feedback prompt names the count-only choice only while repository names are sent", () => {
  assert.match(formatFeedbackPrompt("repo"), /diffci telemetry --mode count-only/);
  assert.doesNotMatch(formatFeedbackPrompt("count-only"), /diffci telemetry/);
  assert.match(formatFeedbackPrompt("count-only"), /diffci\.com\/#pilot/);
});

test("star prompt shows once per machine, interactive-only and suppressible", () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-star-"));
  const env = { DIFFCI_TELEMETRY_HOME: home };
  try {
    assert.equal(shouldShowStarPrompt({}, env, true), true);
    assert.equal(shouldShowStarPrompt({}, env, false), false);
    assert.equal(shouldShowStarPrompt({ json: true }, env, true), false);
    assert.equal(shouldShowStarPrompt({ quiet: true }, env, true), false);
    assert.equal(shouldShowStarPrompt({}, { ...env, CI: "true" }, true), false);
    assert.equal(shouldShowStarPrompt({}, { ...env, DIFFCI_MCP: "1" }, true), false);
    assert.equal(shouldShowStarPrompt({}, { ...env, DIFFCI_NO_FEEDBACK_PROMPT: "1" }, true), false);
    assert.match(formatStarPrompt(), /https:\/\/github\.com\/DiffCI\/core/);
    markStarPromptShown(env);
    assert.equal(shouldShowStarPrompt({}, env, true), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
