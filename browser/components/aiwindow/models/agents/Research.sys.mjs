/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  MAX_LOOP_ITERATIONS,
  MAX_TOPIC_LENGTH,
  RESEARCH_STEP_CODES,
  ResearchRunner,
  cleanString,
  createDefaultDeps,
  deriveShortTitle,
  isAbortError,
  normalizeTabs,
} from "moz-src:///browser/components/aiwindow/models/agents/ResearchRunner.sys.mjs";
import { EventEmitter } from "resource://gre/modules/EventEmitter.sys.mjs";
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

export {
  MAX_SEARCH_QUERIES,
  MAX_PAGE_SELECTIONS,
  MAX_SELECTED_TABS,
  MAX_LOOP_ITERATIONS,
  MAX_TOPIC_LENGTH,
  MAX_PAGE_CONTENT_CHARS,
  MAX_REPORT_SOURCES,
  RESEARCH_DECISIONS,
  RESEARCH_STEP_CODES,
  RESEARCH_PROMPT_MODULES,
  RESEARCH_PROMPTS,
  normalizeTabs,
  formatClarifyingAnswers,
  ResearchRunner,
} from "moz-src:///browser/components/aiwindow/models/agents/ResearchRunner.sys.mjs";

const lazy = XPCOMUtils.declareLazy({
  AIWindow:
    "moz-src:///browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
  MonitorAgent:
    "moz-src:///browser/components/aiwindow/models/agents/MonitorAgent.sys.mjs",
  log: () =>
    console.createInstance({
      logModule: "ResearchAgent",
      maxLogLevelPref: "browser.smartwindow.research.logLevel",
    }),
});

export const MAX_ACTIVE_REPORTS = 15;
export const RESEARCH_UPDATE_EVENT = "research:update";
export const PREF_RESEARCH_ENABLED = "browser.smartwindow.research.enabled";

const AI_CONTROLS_PREF_BRANCH = "browser.ai.control.";
const MONITOR_BLOCKED_STATE_CHANGED_TOPIC =
  "smartwindow-monitor-blocked-state-changed";
const SHUTDOWN_TOPIC = "quit-application-shutdown";

export const RESEARCH_STATUS = Object.freeze({
  CREATING: "creating",
  RUNNING: "running",
  READY: "ready",
  FAILED: "failed",
  STOPPED: "stopped",
});

/**
 * Thrown when startReport or retry is called while at the active task limit.
 */
export class ResearchLimitError extends Error {
  constructor(activeCount, limit = MAX_ACTIVE_REPORTS) {
    super(`Active research report limit reached (${activeCount}/${limit}).`);
    this.name = "ResearchLimitError";
    this.code = "limit_reached";
    this.activeCount = activeCount;
    this.limit = limit;
  }
}

/**
 * Thrown when startReport or retry is called while the research pref is off.
 */
export class ResearchDisabledError extends Error {
  constructor() {
    super("Research agent is disabled.");
    this.name = "ResearchDisabledError";
    this.code = "disabled";
  }
}

/**
 * Thrown when startReport or retry is called while Smart Window is blocked
 * by AI Controls.
 */
export class ResearchBlockedError extends Error {
  constructor() {
    super("Smart Window is blocked by AI Controls.");
    this.name = "ResearchBlockedError";
    this.code = "blocked";
  }
}

/**
 * @typedef {object} ResearchTabInput
 * @property {string} url - Tab URL.
 * @property {string} [title] - Tab title.
 */

/**
 * @typedef {object} ResearchClarifyingOption
 * @property {string} id - Stable option identifier.
 * @property {string} label - Primary option label.
 * @property {string} [description] - Secondary option description.
 * @property {boolean} [recommended] - Whether this option is recommended.
 */

/**
 * @typedef {object} ResearchClarifyingQuestion
 * @property {string} id - Stable question identifier.
 * @property {string} question - Question text presented to the user.
 * @property {ResearchClarifyingOption[]} options - Up to 3 answer options.
 * @property {boolean} [allowFreeform] - Whether custom text input is allowed.
 * @property {boolean} [skippable] - Whether the user may skip the question.
 */

/**
 * @typedef {object} ResearchQuestionsResult
 * @property {string} title - Short display title for the research card header.
 * @property {string} body - Short intro copy for the research card header.
 * @property {ResearchClarifyingQuestion[]} questions - 0 to 2 questions.
 * @property {string[]} appliedMemories - Memories used to shape the questions.
 */

/**
 * @typedef {object} ResearchAnswerInput
 * @property {string} [question] - Natural-language question text.
 * @property {string} [answer] - Natural-language answer text.
 * @property {string} [questionId] - Question identifier from clarifying card.
 * @property {number} [questionIndex] - Zero-based index from clarifying card.
 * @property {number} [stepIndex] - Zero-based index from scoping contract.
 * @property {?string} [optionId] - Selected option id, or null for custom/skip.
 * @property {string} [text] - Option label or custom text from clarifying card.
 * @property {string} [freeformText] - Custom text from scoping contract.
 * @property {boolean} [skipped] - Whether the question was skipped.
 */

/**
 * @typedef {object} ResearchSource
 * @property {string} id - Stable source identifier (e.g. result_1 or tab_1).
 * @property {string} url - Source URL.
 * @property {string} title - Display source title.
 * @property {boolean} [extracted] - Whether page content was extracted.
 */

/**
 * @typedef {object} ResearchProgressEntry
 * @property {string} code - One of RESEARCH_STEP_CODES.
 * @property {number} timestamp - Epoch ms.
 * @property {object} [data] - Structured step data for Fluent formatting.
 */

/**
 * @typedef {object} ResearchReportRecord
 * @property {string} id - Alias for reportId (kept for Scoping doc parity).
 * @property {string} reportId - Unique report run identifier.
 * @property {?string} windowId - Owning Smart Window identifier, if any.
 * @property {string} topic - User-supplied research topic.
 * @property {string} shortTitle - Short display title while running.
 * @property {string} reportTitle - Generated report headline once ready.
 * @property {string} question - Generated question shown on the Tasks card.
 * @property {string} status - One of RESEARCH_STATUS.
 * @property {string} phase - Latest step code from RESEARCH_STEP_CODES.
 * @property {number} startedAt - Epoch ms when the run started.
 * @property {?number} finishedAt - Epoch ms when the run ended, or null.
 * @property {number} durationMs - Elapsed run duration in milliseconds.
 * @property {ResearchSource[]} sources - Discovered and read sources.
 * @property {number} pagesRead - Count of successfully extracted pages.
 * @property {ResearchProgressEntry[]} progressLog - Ordered step log entries.
 * @property {string} slug - Stored AITab slug once persisted.
 * @property {string} reportUrl - Viewer URL (about:smartpage?page=...) once ready.
 * @property {boolean} dismissed - Whether the status bar was dismissed.
 * @property {?string} error - Error message when status is failed, else null.
 * @property {string[]} appliedMemories - Memories applied to this report.
 */

function cloneReport(record) {
  if (!record) {
    return null;
  }
  return {
    ...record,
    sources: record.sources.map(source => ({ ...source })),
    progressLog: record.progressLog.map(entry => ({
      ...entry,
      data: entry.data ? { ...entry.data } : undefined,
    })),
    appliedMemories: [...record.appliedMemories],
  };
}

/**
 * Parent-process Research Agent service.
 *
 * Exposes the contract shared with Smart Window frontend surfaces (smartbar
 * /research command, status bar, Tasks page, and Phase 1 clarifying card):
 *   - startReport({ topic, tabs, answers, context, windowId, conversation })
 *   - stop(reportId)
 *   - retry(reportId)
 *   - dismiss(reportId)
 *   - getReport(reportId)
 *   - listReports()
 *   - deleteReport(reportId)
 *   - countActiveReports()
 *   - on("research:update", cb) / off("research:update", cb)
 *   - generateQuestions({ topic, tabs, context }) [Phase 1 placeholder]
 */
class ResearchService {
  #emitter = new EventEmitter();
  /** @type {Map<string, ResearchReportRecord>} */
  #reports = new Map();
  /** @type {Map<string, object>} */
  #runInputs = new Map();
  /** @type {Map<string, AbortController>} */
  #controllers = new Map();
  /** @type {Map<string, Promise<void>>} */
  #activePromises = new Map();
  #depsOverride = null;
  #maxActiveReports = MAX_ACTIVE_REPORTS;
  #externalActiveCountFn = null;
  #isBlockedFn = null;
  #pendingStarts = 0;
  #observersAttached = false;

  #observer = {
    observe: (_subject, topic) => {
      if (topic === SHUTDOWN_TOPIC) {
        this.uninit();
        return;
      }
      if (
        topic === MONITOR_BLOCKED_STATE_CHANGED_TOPIC ||
        topic === "nsPref:changed"
      ) {
        this.onBlockedStateChanged().catch(error =>
          lazy.log.error("Failed handling AI Controls state change", error)
        );
      }
    },
  };

  /**
   * Whether the research feature flag is enabled (defaults to false).
   *
   * @returns {boolean}
   */
  get isEnabled() {
    return Services.prefs.getBoolPref(PREF_RESEARCH_ENABLED, false);
  }

  /**
   * Whether Smart Window is blocked by AI Controls.
   *
   * @returns {boolean}
   */
  get isBlocked() {
    if (typeof this.#isBlockedFn === "function") {
      return Boolean(this.#isBlockedFn());
    }
    return Boolean(lazy.AIWindow.isBlocked);
  }

  /**
   * Cancels all in-flight research reports when Smart Window is blocked by
   * AI Controls.
   *
   * @returns {Promise<number>} Number of active reports stopped.
   */
  async onBlockedStateChanged() {
    if (!this.isBlocked) {
      return 0;
    }
    return this.#stopAllActive("Blocked by AI Controls");
  }

  /**
   * Aborts all in-flight runs and removes lifecycle observers on shutdown.
   */
  uninit() {
    for (const controller of this.#controllers.values()) {
      controller.abort(new DOMException("Shutting down", "AbortError"));
    }
    this.#controllers.clear();
    this.#detachObservers();
  }

  on(event, listener) {
    this.#emitter.on(event, listener);
  }

  off(event, listener) {
    this.#emitter.off(event, listener);
  }

  /**
   * Number of research reports currently in creating or running status.
   *
   * @returns {number}
   */
  countActiveReports() {
    let active = 0;
    for (const report of this.#reports.values()) {
      if (
        report.status === RESEARCH_STATUS.CREATING ||
        report.status === RESEARCH_STATUS.RUNNING
      ) {
        active++;
      }
    }
    return active;
  }

  /**
   * Phase 1 (AIACT-241) contract placeholder for clarifying question
   * generation. Returns zero questions until the Phase 1 model call lands so
   * M1/M2 frontend flows can proceed straight to startReport.
   *
   * @param {object} [options]
   * @param {?string} [options.topic]
   * @param {ResearchTabInput[]} [options.tabs]
   * @param {string} [options.context]
   * @returns {Promise<ResearchQuestionsResult>}
   */
  async generateQuestions({ topic = null, tabs = [], context = "" } = {}) {
    // TODO(AIACT-241): Replace with real Phase 1 constrained-JSON model call.
    void tabs;
    void context;
    const shortTitle = deriveShortTitle(topic || "Research");
    return {
      title: shortTitle,
      body: "",
      questions: [],
      appliedMemories: [],
    };
  }

  /**
   * Starts a background Phase 2 research report and returns its handle
   * immediately so chat decouples while progress streams over
   * `research:update`.
   *
   * @param {object} options
   * @param {string} options.topic
   * @param {ResearchTabInput[]} [options.tabs]
   * @param {Array<ResearchAnswerInput|string>} [options.answers]
   * @param {string} [options.context]
   * @param {?string} [options.windowId]
   * @param {object} [options.conversation]
   * @param {Function} [options.onProgress]
   * @param {number} [options.maxIterations]
   * @param {boolean} [options.generateIntermediateReport]
   * @param {object} [options.deps]
   * @returns {Promise<{reportId: string, id: string}>}
   */
  async startReport({
    topic,
    tabs = [],
    answers = [],
    context = "",
    windowId = null,
    conversation = null,
    onProgress = null,
    maxIterations = MAX_LOOP_ITERATIONS,
    generateIntermediateReport = false,
    deps = null,
  } = {}) {
    this.#assertEnabledAndUnblocked();

    const cleanedTopic = cleanString(topic).slice(0, MAX_TOPIC_LENGTH);
    if (!cleanedTopic) {
      throw new Error("startReport requires a non-empty topic.");
    }

    await this.#assertWithinActiveLimit();

    const reportId = crypto.randomUUID();
    const now = Date.now();
    /** @type {ResearchReportRecord} */
    const record = {
      id: reportId,
      reportId,
      windowId,
      topic: cleanedTopic,
      shortTitle: deriveShortTitle(cleanedTopic),
      reportTitle: "",
      question: cleanedTopic,
      status: RESEARCH_STATUS.CREATING,
      phase: RESEARCH_STEP_CODES.GENERATING_QUERIES,
      startedAt: now,
      finishedAt: null,
      durationMs: 0,
      sources: [],
      pagesRead: 0,
      progressLog: [],
      slug: "",
      reportUrl: "",
      dismissed: false,
      error: null,
      appliedMemories: [],
    };

    const runInput = {
      topic: cleanedTopic,
      tabs: normalizeTabs(tabs),
      answers: Array.isArray(answers) ? [...answers] : [],
      context: cleanString(context),
      windowId,
      conversation,
      onProgress,
      maxIterations,
      generateIntermediateReport,
      deps,
    };

    this.#reports.set(reportId, record);
    this.#runInputs.set(reportId, runInput);
    this.#launchRun(reportId, record, runInput);

    return { reportId, id: reportId };
  }

  /**
   * Stops an in-flight research run.
   *
   * @param {string} reportId
   * @param {string} [reason]
   * @returns {Promise<boolean>} True if an active run was stopped.
   */
  async stop(reportId, reason = "Stopped by user") {
    const record = this.#reports.get(reportId);
    if (
      !record ||
      (record.status !== RESEARCH_STATUS.CREATING &&
        record.status !== RESEARCH_STATUS.RUNNING)
    ) {
      return false;
    }

    const controller = this.#controllers.get(reportId);
    this.#controllers.delete(reportId);
    controller?.abort(new DOMException(reason, "AbortError"));

    const now = Date.now();
    record.status = RESEARCH_STATUS.STOPPED;
    record.phase = RESEARCH_STEP_CODES.STOPPED;
    record.finishedAt = now;
    record.durationMs = Math.max(0, now - record.startedAt);
    record.dismissed = false;
    record.progressLog.push({
      code: RESEARCH_STEP_CODES.STOPPED,
      timestamp: now,
    });
    this.#emitUpdate(record);
    return true;
  }

  /**
   * Retries a failed or stopped research report using its saved inputs.
   *
   * @param {string} reportId
   * @returns {Promise<{reportId: string, id: string}>}
   */
  async retry(reportId) {
    const record = this.#reports.get(reportId);
    const runInput = this.#runInputs.get(reportId);
    if (!record || !runInput) {
      throw new Error(`Unknown research report: ${reportId}`);
    }
    if (
      record.status === RESEARCH_STATUS.CREATING ||
      record.status === RESEARCH_STATUS.RUNNING
    ) {
      return { reportId, id: reportId };
    }

    this.#assertEnabledAndUnblocked();
    await this.#assertWithinActiveLimit();

    const now = Date.now();
    record.status = RESEARCH_STATUS.CREATING;
    record.phase = RESEARCH_STEP_CODES.GENERATING_QUERIES;
    record.startedAt = now;
    record.finishedAt = null;
    record.durationMs = 0;
    record.sources = [];
    record.pagesRead = 0;
    record.progressLog = [];
    record.slug = "";
    record.reportUrl = "";
    record.reportTitle = "";
    record.dismissed = false;
    record.error = null;

    this.#launchRun(reportId, record, runInput);
    return { reportId, id: reportId };
  }

  /**
   * Dismisses the status bar for a report until its next status change.
   *
   * @param {string} reportId
   * @returns {boolean}
   */
  dismiss(reportId) {
    const record = this.#reports.get(reportId);
    if (!record) {
      return false;
    }
    record.dismissed = true;
    this.#emitUpdate(record);
    return true;
  }

  /**
   * @param {string} reportId
   * @returns {?ResearchReportRecord}
   */
  getReport(reportId) {
    return cloneReport(this.#reports.get(reportId));
  }

  /**
   * Lists known reports, newest first.
   *
   * @returns {ResearchReportRecord[]}
   */
  listReports() {
    return [...this.#reports.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(cloneReport);
  }

  /**
   * Deletes a report from the registry and removes any persisted GenTab row.
   *
   * @param {string} reportId
   * @returns {Promise<boolean>}
   */
  async deleteReport(reportId) {
    const record = this.#reports.get(reportId);
    if (!record) {
      return false;
    }

    const controller = this.#controllers.get(reportId);
    this.#controllers.delete(reportId);
    controller?.abort(new DOMException("Deleted by user", "AbortError"));

    const slug = record.slug;
    this.#reports.delete(reportId);
    this.#runInputs.delete(reportId);
    this.#activePromises.delete(reportId);

    if (slug) {
      const deps = { ...createDefaultDeps(), ...(this.#depsOverride ?? {}) };
      await deps.deleteAITabPage(slug).catch(error => {
        lazy.log.warn(
          `Could not delete AITab page "${slug}" for report ${reportId}: ${error.message ?? error}`
        );
      });
    }

    this.#emitter.emit(RESEARCH_UPDATE_EVENT, {
      id: reportId,
      reportId,
      deleted: true,
    });
    return true;
  }

  /**
   * Awaits completion of an active run if one is in flight.
   *
   * @param {string} reportId
   * @returns {Promise<?ResearchReportRecord>}
   */
  async waitForReport(reportId) {
    const promise = this.#activePromises.get(reportId);
    if (promise) {
      await promise;
    }
    return this.getReport(reportId);
  }

  _configureForTesting({
    deps = null,
    maxActiveReports = MAX_ACTIVE_REPORTS,
    externalActiveCountFn = null,
    isBlockedFn = null,
  } = {}) {
    this.#depsOverride = deps;
    this.#maxActiveReports = maxActiveReports;
    this.#externalActiveCountFn = externalActiveCountFn;
    this.#isBlockedFn = isBlockedFn;
  }

  _resetForTesting() {
    for (const controller of this.#controllers.values()) {
      controller.abort(new DOMException("Reset for testing", "AbortError"));
    }
    this.#controllers.clear();
    this.#activePromises.clear();
    this.#reports.clear();
    this.#runInputs.clear();
    this.#depsOverride = null;
    this.#maxActiveReports = MAX_ACTIVE_REPORTS;
    this.#externalActiveCountFn = null;
    this.#isBlockedFn = null;
    this.#pendingStarts = 0;
    this.#detachObservers();
    this.#emitter = new EventEmitter();
  }

  #assertEnabledAndUnblocked() {
    if (!this.isEnabled) {
      throw new ResearchDisabledError();
    }
    if (this.isBlocked) {
      throw new ResearchBlockedError();
    }
  }

  async #getExternalActiveCount() {
    if (typeof this.#externalActiveCountFn === "function") {
      return Number(await this.#externalActiveCountFn()) || 0;
    }
    try {
      const monitors = await lazy.MonitorAgent.listMonitors();
      return Array.isArray(monitors)
        ? monitors.filter(monitor => monitor?.enabled).length
        : 0;
    } catch (error) {
      lazy.log.warn(
        `Could not read active monitor count for shared task limit: ${error?.message ?? error}`
      );
      return 0;
    }
  }

  async #assertWithinActiveLimit() {
    this.#pendingStarts++;
    try {
      const externalActive = await this.#getExternalActiveCount();
      // Subtract 1 for this in-flight start itself.
      const otherPending = Math.max(0, this.#pendingStarts - 1);
      const totalActive =
        this.countActiveReports() + otherPending + externalActive;
      if (totalActive >= this.#maxActiveReports) {
        throw new ResearchLimitError(totalActive, this.#maxActiveReports);
      }
      // Re-check enabled/blocked in case state flipped while awaiting MonitorAgent.
      this.#assertEnabledAndUnblocked();
    } finally {
      this.#pendingStarts--;
    }
  }

  async #stopAllActive(reason = "Stopped") {
    const activeIds = [];
    for (const [reportId, record] of this.#reports.entries()) {
      if (
        record.status === RESEARCH_STATUS.CREATING ||
        record.status === RESEARCH_STATUS.RUNNING
      ) {
        activeIds.push(reportId);
      }
    }
    let stoppedCount = 0;
    for (const reportId of activeIds) {
      if (await this.stop(reportId, reason)) {
        stoppedCount++;
      }
    }
    return stoppedCount;
  }

  #attachObservers() {
    if (this.#observersAttached) {
      return;
    }
    this.#observersAttached = true;
    Services.obs.addObserver(
      this.#observer,
      MONITOR_BLOCKED_STATE_CHANGED_TOPIC
    );
    Services.obs.addObserver(this.#observer, SHUTDOWN_TOPIC);
    Services.prefs.addObserver(AI_CONTROLS_PREF_BRANCH, this.#observer);
  }

  #detachObservers() {
    if (!this.#observersAttached) {
      return;
    }
    this.#observersAttached = false;
    try {
      Services.obs.removeObserver(
        this.#observer,
        MONITOR_BLOCKED_STATE_CHANGED_TOPIC
      );
    } catch {}
    try {
      Services.obs.removeObserver(this.#observer, SHUTDOWN_TOPIC);
    } catch {}
    try {
      Services.prefs.removeObserver(AI_CONTROLS_PREF_BRANCH, this.#observer);
    } catch {}
  }

  #launchRun(reportId, record, runInput) {
    this.#attachObservers();
    const controller = new AbortController();
    this.#controllers.set(reportId, controller);
    this.#emitUpdate(record);

    const runPromise = this.#executeRun(
      reportId,
      record,
      runInput,
      controller
    ).finally(() => {
      if (this.#controllers.get(reportId) === controller) {
        this.#controllers.delete(reportId);
      }
      if (this.#activePromises.get(reportId) === runPromise) {
        this.#activePromises.delete(reportId);
      }
      if (!this.#activePromises.size) {
        this.#detachObservers();
      }
    });
    this.#activePromises.set(reportId, runPromise);
  }

  async #executeRun(reportId, record, runInput, controller) {
    const mergedDeps = {
      ...(this.#depsOverride ?? {}),
      ...(runInput.deps ?? {}),
    };
    const runner = new ResearchRunner({
      id: reportId,
      topic: runInput.topic,
      tabs: runInput.tabs,
      answers: runInput.answers,
      context: runInput.context,
      conversation: runInput.conversation,
      signal: controller.signal,
      maxIterations: runInput.maxIterations,
      generateIntermediateReport: runInput.generateIntermediateReport,
      deps: Object.keys(mergedDeps).length ? mergedDeps : null,
      onProgress: async event => {
        if (
          controller.signal.aborted ||
          this.#reports.get(reportId) !== record
        ) {
          return;
        }
        const statusChanged = record.status === RESEARCH_STATUS.CREATING;
        if (statusChanged) {
          record.status = RESEARCH_STATUS.RUNNING;
          record.dismissed = false;
        }
        record.phase = event.code;
        record.sources = event.sources ?? record.sources;
        record.pagesRead = event.pagesRead ?? record.pagesRead;
        record.durationMs = Math.max(0, Date.now() - record.startedAt);
        record.progressLog.push({
          code: event.code,
          data: event.data,
          timestamp: event.timestamp,
        });
        this.#emitUpdate(record);
        await runInput.onProgress?.(cloneReport(record));
      },
    });

    try {
      const result = await runner.runLoop();
      if (controller.signal.aborted || this.#reports.get(reportId) !== record) {
        return;
      }
      const now = Date.now();
      record.status = RESEARCH_STATUS.READY;
      record.phase = RESEARCH_STEP_CODES.COMPLETED;
      record.reportTitle = result.reportTitle || record.shortTitle;
      record.slug = result.slug;
      record.reportUrl = result.reportUrl;
      record.sources = result.sources;
      record.pagesRead = result.pagesRead;
      record.finishedAt = now;
      record.durationMs = Math.max(0, now - record.startedAt);
      record.dismissed = false;
      this.#emitUpdate(record);
    } catch (error) {
      if (this.#reports.get(reportId) !== record) {
        return;
      }
      if (controller.signal.aborted || isAbortError(error)) {
        if (record.status !== RESEARCH_STATUS.STOPPED) {
          const now = Date.now();
          record.status = RESEARCH_STATUS.STOPPED;
          record.phase = RESEARCH_STEP_CODES.STOPPED;
          record.finishedAt = now;
          record.durationMs = Math.max(0, now - record.startedAt);
          record.dismissed = false;
          this.#emitUpdate(record);
        }
        return;
      }
      const now = Date.now();
      record.status = RESEARCH_STATUS.FAILED;
      record.phase = RESEARCH_STEP_CODES.FAILED;
      record.error = error?.message ?? String(error);
      record.finishedAt = now;
      record.durationMs = Math.max(0, now - record.startedAt);
      record.dismissed = false;
      record.progressLog.push({
        code: RESEARCH_STEP_CODES.FAILED,
        data: { error: record.error },
        timestamp: now,
      });
      lazy.log.error(`Research report ${reportId} failed: ${record.error}`);
      this.#emitUpdate(record);
    }
  }

  #emitUpdate(record) {
    this.#emitter.emit(RESEARCH_UPDATE_EVENT, cloneReport(record));
  }
}

export const Research = new ResearchService();

// Bound module-level helpers matching the FE M1/L2 contract names so callers
// can import either `Research` or individual functions.
export const startReport = options => Research.startReport(options);
export const stop = reportId => Research.stop(reportId);
export const retry = reportId => Research.retry(reportId);
export const dismiss = reportId => Research.dismiss(reportId);
export const getReport = reportId => Research.getReport(reportId);
export const listReports = () => Research.listReports();
export const deleteReport = reportId => Research.deleteReport(reportId);
export const countActiveReports = () => Research.countActiveReports();
export const generateQuestions = options => Research.generateQuestions(options);
